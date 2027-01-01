import { translateApp, useI18n, type Translate } from "../i18n";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Blocks,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  LockKeyhole,
  Folder,
  GitBranch,
  LoaderCircle,
  MoreHorizontal,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Plus,
  Plugin,
  Trash2,
  Upload,
  Wrench,
  X,
} from "../lib/icons";
import { BrandIcon } from "../components/BrandIcon";
import { createSourceIconFactory } from "../lib/source-icon";
import { McpSourceIcon } from "../lib/customize-source-icons";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { useAppStore } from "../stores";
import { invalidateConversationDraftSelection } from "../stores/conversation-drafts";
import { pushToast } from "./ToastContainer";
import { showConfirm, showPrompt } from "./DialogService";
import {
  apiBase,
  authHeaders,
  errorMessageFromResponseText,
  fetchWithTimeout,
  LONG_HTTP_TIMEOUT_MS,
  pluginAssetResourceUrlWithToken,
} from "../protocol/api";
import { sendClientCommand } from "../protocol/ws-outbox";
import { fetchJsonWithStartupRetry, formatSettingsLoadError } from "./settings-load";
import "../styles/shared-controls.css";
import "./PluginsTab.css";
import { consumePendingPluginDeepLink, openSettings, type PluginDeepLinkIntent } from "../lib/settings-navigation";
import { openPluginEditor } from "../lib/plugin-editor-navigation";
import { desktop, isDesktop, pickDirectory, runtime } from "../desktop/runtime";
import { currentSettingsHost } from "../protocol/settings-host";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { RemoteHostMismatchCard } from "./settings-shared";
import { normalizeWorkspaceRoot, workspaceRootsEqual } from "../lib/workspace-path";
import { PluginMarketplaceDialog, type MarketplaceAddParams } from "./PluginMarketplaceDialog";
import { MarketplaceRemoveDialog, MarketplaceSettings, marketplaceName } from "./MarketplaceSettings";
import { InstalledSkillDetailsDialog } from "./InstalledSkillDetailsDialog";
import { useSkillSettings } from "./useSkillSettings";
import { openPreferredWebLink } from "../lib/open-preferred-target";
import {
  captureExtensionSettingsOwner,
  extensionSettingsOwnerMatches,
  publishExtensionSettingsChange,
  subscribeExtensionSettingsChanges,
  type ExtensionSettingsOwner,
} from "../lib/extension-settings-events";

const PluginInstallModal = lazy(() => import("./PluginInstallModal"));

// SBtT.q in desktop 26.1218, used by fcHg.V. See NOTICE.source-plugin-breadcrumb.
const PluginBreadcrumbChevron = createSourceIconFactory({
  "chevron-right-lg-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M5.625 12.625c-0.2 0.2125-0.2 0.5375 0 0.75 0.2125 0.2 0.5375 0.2 0.75 0l4.7625-4.7625c0.3375-0.3375 0.3375-0.8875 0-1.225l-4.7625-4.7625c-0.2125-0.2-0.5375-0.2-0.75 0-0.2 0.2125-0.2 0.5375 0 0.75l4.6375 4.625-4.6375 4.625z" fill="currentColor"/>',
  },
})(["chevron-right-lg-light-16"]);

export type PluginEntry = {
  id?: string;
  name: string;
  displayName?: string;
  description?: string;
  shortDescription?: string;
  longDescription?: string;
  developerName?: string;
  category?: string;
  capabilities?: string[];
  version?: string;
  websiteUrl?: string;
  privacyPolicyUrl?: string;
  termsOfServiceUrl?: string;
  iconUrl?: string;
  iconVariant?: "composer" | "logo" | "logo-dark";
  iconVariants?: ("composer" | "logo" | "logo-dark")[];
  marketplace?: string;
  load_errors?: string[];
  dependencies?: string[];
  brandColor?: string;
  defaultPrompt?: string[];
  path: string;
  manifest_path?: string;
  skill_count?: number;
  mcp_server_count?: number;
  app_count?: number;
  hook_count?: number;
  runtime_support?: {
    skills?: boolean;
    mcp_servers?: boolean;
    apps?: boolean;
    hooks?: boolean;
  };
  enabled: boolean;
  disabled?: boolean;
  managed?: boolean;
  policy_managed?: boolean;
  user_config_writable?: boolean;
  feature_disabled?: boolean;
  managed_enabled?: boolean | null;
  mcp_server_names?: string[];
  enablement_source?: string;
};

type PluginSettingsPayload = {
  plugins?: PluginEntry[];
  plugins_enabled?: boolean;
  runtime_refresh?: { ok?: boolean; warnings?: string[]; errors?: string[]; refreshed?: string[] };
};

type CatalogPlugin = {
  id: string;
  name: string;
  description?: string;
  category?: string;
  load_error?: string;
  interface?: { displayName?: string; shortDescription?: string; longDescription?: string; developerName?: string; category?: string;
    capabilities?: string[]; websiteUrl?: string; privacyPolicyUrl?: string; termsOfServiceUrl?: string };
  version?: string;
  longDescription?: string;
  capabilities?: string[];
  skills?: string | string[];
  mcpServers?: string | Record<string, unknown>;
  apps?: string | unknown[] | Record<string, unknown>;
  hooks?: string | unknown[] | Record<string, unknown>;
  iconUrl?: string;
  iconDarkUrl?: string;
  iconAsset?: string;
  iconDarkAsset?: string;
  iconVariant?: "composer" | "logo" | "logo-dark";
  iconVariants?: ("composer" | "logo" | "logo-dark")[];
  path?: string;
  mcp_server_names?: string[];
  skill_summaries?: { name: string; displayName?: string; description?: string }[];
  defaultPrompt?: string[];
  skill_count?: number;
  mcp_server_count?: number;
  app_count?: number;
  hook_count?: number;
  teams?: unknown[];
  installation?: { available: boolean; reason?: string };
};
type PluginDirectoryTab = "public" | "workspace" | "teams" | "personal";
export type PluginMarketplace = { name: string; status: string; error?: string; source: Record<string, string>; plugins: CatalogPlugin[];
  isBuiltIn?: boolean; isConfigured?: boolean; canManage?: boolean; directory?: PluginDirectoryTab;
  workspaceName?: string; organization?: { structure?: string; name?: string }; teams?: unknown[];
  interface?: { displayName?: string }; materialized_path?: string };

// Mirrors V5Lc in webview.asar (320801.ccdf3c3416.js) + featured section title bar (92353.6a8b8f8ed8.js).
const PLUGIN_CATALOG_SKELETON_ROWS = [
  { key: "first", titleWidth: "80px", descriptionWidth: "60%" },
  { key: "second", titleWidth: "64px", descriptionWidth: "50%" },
  { key: "third", titleWidth: "96px", descriptionWidth: "66.6667%" },
  { key: "fourth", titleWidth: "64px", descriptionWidth: "40%" },
  { key: "fifth", titleWidth: "80px", descriptionWidth: "60%" },
  { key: "sixth", titleWidth: "64px", descriptionWidth: "50%" },
] as const;

function PluginCatalogSkeleton({ label }: { label: string }) {
  return (
    <div className="plugin-catalog-skeleton" role="status" data-testid="plugin-catalog-skeleton">
      <span className="plugin-sr-only">{label}</span>
      <div className="plugin-catalog-skeleton-heading" aria-hidden="true" />
      <div className="plugin-discover-grid plugin-catalog-skeleton-grid" aria-hidden="true">
        {PLUGIN_CATALOG_SKELETON_ROWS.map((row) => (
          <div className="plugin-catalog-skeleton-row" key={row.key}>
            <div className="plugin-catalog-skeleton-icon" />
            <div className="plugin-catalog-skeleton-copy">
              <div className="plugin-catalog-skeleton-bar" style={{ width: row.titleWidth }} />
              <div className="plugin-catalog-skeleton-bar" style={{ width: row.descriptionWidth }} />
            </div>
            <div className="plugin-catalog-skeleton-action" />
          </div>
        ))}
      </div>
    </div>
  );
}
type MarketplaceRemoval = { source: PluginMarketplace; api: string; headers: HeadersInit; workspaceRoot: string };

const runtimeErrors = (payload: PluginSettingsPayload): string[] => {
  if (payload?.runtime_refresh?.ok !== false) return [];
  const rawErrors = Array.isArray(payload.runtime_refresh.errors) ? payload.runtime_refresh.errors : [];
  const rawWarnings = Array.isArray(payload.runtime_refresh.warnings) ? payload.runtime_refresh.warnings : [];
  const errors = [...rawErrors, ...rawWarnings];
  return errors.length ? errors : [translateApp("运行时能力刷新未完成。")];
};

const isValidCatalogPlugin = (plugin: unknown): plugin is CatalogPlugin => {
  if (!plugin || typeof plugin !== "object" || Array.isArray(plugin)) return false;
  const entry = plugin as Record<string, unknown>;
  return typeof entry.id === "string" && entry.id.trim().length > 0
    && typeof entry.name === "string" && entry.name.trim().length > 0;
};

const normalizeMarketplaces = (marketplaces: unknown): PluginMarketplace[] => (
  (Array.isArray(marketplaces) ? marketplaces : [])
    .filter((source): source is PluginMarketplace => Boolean(source && typeof source === "object" && !Array.isArray(source)))
    .map((source) => ({
      ...source,
      plugins: Array.isArray(source.plugins) ? source.plugins.filter(isValidCatalogPlugin) : [],
    }))
);

const isValidPluginEntry = (plugin: unknown): plugin is PluginEntry => {
  if (!plugin || typeof plugin !== "object" || Array.isArray(plugin)) return false;
  const entry = plugin as Record<string, unknown>;
  return typeof entry.name === "string" && entry.name.trim().length > 0
    && typeof entry.path === "string" && entry.path.trim().length > 0;
};

const normalizePlugins = (plugins: unknown, pluginsEnabled = true): PluginEntry[] => (
  (Array.isArray(plugins) ? plugins : [])
    .filter(isValidPluginEntry)
    .map((plugin) => ({
      ...plugin,
      enabled: plugin.enabled === true && pluginsEnabled,
      feature_disabled: !pluginsEnabled,
      iconUrl: plugin.iconUrl || (plugin.iconVariant
        ? pluginAssetResourceUrlWithToken(plugin.path, plugin.iconVariant)
        : undefined),
    }))
);

const reportRuntimeRefresh = (payload: PluginSettingsPayload): boolean => {
  const refresh = payload.runtime_refresh;
  if (!refresh || refresh.ok !== false) return true;
  const errors = runtimeErrors(payload);
  const detail = errors.length > 0
    ? errors.join("；")
    : translateApp("运行时能力刷新失败，请重试或重启 MiniCode");
  pushToast(translateApp("插件配置已保存，但尚未完全加载：{detail}", { detail }), "warning");
  return false;
};

const operationError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error || translateApp("未知错误"));

const pluginErrorText = (plugin: PluginEntry): string => (Array.isArray(plugin.load_errors) ? plugin.load_errors : []).map((error) =>
  error === "dependency-unsatisfied"
    ? (Array.isArray(plugin.dependencies) && plugin.dependencies.length ? translateApp("插件依赖尚未满足，请检查：{deps}", { deps: plugin.dependencies.join("、") }) : translateApp("插件依赖尚未满足"))
    : error,
).join("；");

type PluginOperation = "" | "refresh" | "state" | "remove" | "install" | "import" | "package" | "marketplace";

const startCreatePluginConversation = (workspaceRoot: string, locale: string) => {
  const state = useAppStore.getState();
  const prompt = locale === "en-US"
    ? "$plugin-creator Help me create a new MiniCode plugin with manifest, skills, and MCP configuration."
    : "$plugin-creator 请帮我创建一个新的 MiniCode 插件，包含插件清单、技能与 MCP 配置。";
  state.startConversationDraft({
    forceNew: true,
    workspaceRoot: workspaceRoot || undefined,
    bindWorkspace: Boolean(workspaceRoot),
    appMode: state.appMode,
  });
  state.setDraft(prompt);
  useAppStore.setState({ settingsOpen: false, skillsMarketplaceOpen: false, skillsMarketplaceReturnTarget: "app", skillsMarketplaceReturnSettingsTab: null });
  const chat = state.panelSlots.find((slot) => slot.kind === "chat");
  if (chat) {
    const maximized = state.panelSlots.find((slot) => slot.maximized && slot.id !== chat.id);
    if (maximized) state.togglePanelMaximized(maximized.id);
    state.focusPanel(chat.id);
  } else {
    state.addPanel({ id: "main-chat", kind: "chat", label: translateApp("对话") });
  }
  window.requestAnimationFrame(() => window.dispatchEvent(new Event("composer:focus")));
};

const requireSuccessfulResponse = async (response: Response, fallback: string): Promise<void> => {
  if (response.ok) return;
  const text = await response.text().catch(() => "");
  throw new Error(errorMessageFromResponseText(text, fallback || `HTTP ${response.status}`));
};

export function PluginSettingsToolbar({ onAddMarketplace, onAddMcpServer, onCreatePlugin, onImportPlugin, onImportPluginArchive, busy = false, onBrowseDirectory }: {
  onAddMarketplace: () => void;
  onAddMcpServer: () => void;
  onCreatePlugin?: () => void;
  onImportPlugin?: () => void;
  onImportPluginArchive?: () => void;
  busy?: boolean;
  onBrowseDirectory?: () => void;
}) {
  const { t, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const items: ContextMenuItem[] = [
    {
      label: t("创建插件"),
      icon: <Plugin />,
      onClick: onCreatePlugin ?? (() => startCreatePluginConversation(workingDirectory, locale)),
    },
    ...(onImportPlugin ? [{
      label: isEn ? "Import plugin folder" : "导入插件文件夹",
      icon: <Folder size={15} />,
      onClick: onImportPlugin,
    }] : []),
    ...(onImportPluginArchive ? [{
      label: isEn ? "Import plugin .zip archive" : "导入插件 .zip 压缩包",
      icon: <Upload size={15} />,
      onClick: onImportPluginArchive,
    }] : []),
    { label: t("添加插件市场"), icon: <Plus />, onClick: onAddMarketplace },
    { label: t("添加 MCP 服务器"), icon: <McpSourceIcon />, onClick: onAddMcpServer },
  ];
  return <div className="plugin-settings-toolbar">
    <button type="button" className="settings-action-button" onClick={onBrowseDirectory ?? (() => useAppStore.getState().toggleSkillsMarketplace("settings", "plugins"))}>{t("浏览目录")}</button>
    <button type="button" className="plugin-primary-button" disabled={busy} aria-haspopup="menu" aria-expanded={Boolean(menu)} onClick={event => setMenu(menu ? null : event.currentTarget)}>{t("添加")}<ChevronDown size={16} /></button>
    {menu && <ContextMenu position={{ x: 0, y: 0 }} anchor={menu} className="plugin-add-menu" itemFontSize="var(--text-chrome)" onClose={() => setMenu(null)} ariaLabel={t("添加插件")} items={items} />}
  </div>;
}

const isPluginSourcesTarget = (target: string | undefined, t: Translate): boolean =>
  Boolean(target && (target === "插件来源" || target === "添加插件市场" || target === t("插件来源") || target === t("添加插件市场")));

export const PluginsTab = ({ catalog = false, toolbarHost, active = true, loadInventory = active, searchTarget, onMarketplaceDialogClose, managedToolbar = false, search, marketplaceRequest = 0, importRequest = null, onPluginsChange, onMarketplacesChange, managedView = "plugins" }: {
  catalog?: boolean; toolbarHost?: HTMLElement | null; active?: boolean; searchTarget?: string; onMarketplaceDialogClose?: () => void;
  managedToolbar?: boolean; search?: string; marketplaceRequest?: number; importRequest?: { seq: number; mode: "folder" | "archive" } | null; onPluginsChange?: (count: number) => void; loadInventory?: boolean;
  onMarketplacesChange?: (count: number) => void; managedView?: "plugins" | "marketplaces";
}) => {
  const { t, locale, formatMessage } = useI18n();
  const { hostId, selectedHost, selectHost } = useSettingsHost(!catalog && active);
  const windowHost = currentSettingsHost();
  const hostMismatch = !catalog && hostId !== windowHost.id;
  const effectiveActive = active && !hostMismatch;
  const effectiveLoadInventory = loadInventory && !hostMismatch;
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const mcpServers = useAppStore((s) => s.mcpServers);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const [plugins, setPlugins] = useState<PluginEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [savingName, setSavingName] = useState("");
  const loadSeqRef = useRef(0);
  const operationRef = useRef<PluginOperation>("");
  const [activeOperation, setActiveOperation] = useState<PluginOperation>("");
  const [marketplaces, setMarketplaces] = useState<PluginMarketplace[]>([]);
  const [marketplacesLoaded, setMarketplacesLoaded] = useState(false);
  const [marketplaceError, setMarketplaceError] = useState("");
  const [marketplacesLoading, setMarketplacesLoading] = useState(false);
  const [removingMarketplace, setRemovingMarketplace] = useState<MarketplaceRemoval>();
  const [upgradingMarketplace, setUpgradingMarketplace] = useState("");
  const openMarketplaceRemoval = (source: PluginMarketplace) => setRemovingMarketplace({ source, api: apiBase(), headers: authHeaders(), workspaceRoot: workingDirectory });
  const removalOwnerActive = (target: MarketplaceRemoval) => target.api === apiBase()
    && new Headers(target.headers).get("X-MiniCode-Token") === new Headers(authHeaders()).get("X-MiniCode-Token");
  const [query, setQuery] = useState("");
  const catalogSearchInput = useRef<HTMLInputElement>(null);
  const catalogHeaderRef = useRef<HTMLDivElement>(null);
  const [catalogHeaderScrolled, setCatalogHeaderScrolled] = useState(false);
  const [directory, setDirectory] = useState<PluginDirectoryTab>("public");
  const [marketplaceDialogOpen, setMarketplaceDialogOpen] = useState(false);
  const [addMenu, setAddMenu] = useState<HTMLElement | null>(null);
  const [cardMenu, setCardMenu] = useState<{ plugin: PluginEntry; anchor: HTMLElement } | null>(null);
  const [installModalTarget, setInstallModalTarget] = useState<{ plugin: CatalogPlugin; source: PluginMarketplace; prompt?: string } | null>(null);
  const [toolsDialogPlugin, setToolsDialogPlugin] = useState<PluginEntry | null>(null);
  const [onboardingCard, setOnboardingCard] = useState<{ plugin: PluginEntry; displayName: string; skillName: string } | null>(null);
  const isEn = locale === "en-US";
  const selectedCategoryId = useAppStore(state => state.skillsMarketplaceSelectedCategoryId);
  const marketplaceRequestRef = useRef<AbortController | null>(null);
  const [detail, setDetail] = useState<{ id: string; installed?: PluginEntry; catalog?: CatalogPlugin; source?: PluginMarketplace } | null>(null);
  const [skillDetailPath, setSkillDetailPath] = useState<string | null>(null);
  const [catalogSkillDetail, setCatalogSkillDetail] = useState<{
    entry: CatalogPlugin;
    source: PluginMarketplace;
    skill: NonNullable<CatalogPlugin["skill_summaries"]>[number];
  } | null>(null);
  const detailedPlugin = detail ? plugins.find(plugin => (plugin.id || plugin.name) === detail.id) : undefined;
  const { pluginSkills, loading: skillsLoading, error: skillsError, pendingPath: pendingSkillPath, reload: reloadSkills, toggle: toggleSkill } = useSkillSettings(effectiveActive && Boolean(detailedPlugin));
  useEffect(() => { setSkillDetailPath(null); setCatalogSkillDetail(null); }, [detail?.id, workingDirectory]);
  const tryPlugin = (plugin: PluginEntry, name: string, prompt = plugin.defaultPrompt?.map(value => value.trim()).find(Boolean) || "") => {
    const state = useAppStore.getState();
    state.addSelectedMention({ kind: "plugin", configName: plugin.id || plugin.name, name, path: `plugin://${plugin.id || plugin.name}` });
    if (prompt) state.setDraft(state.draft ? `${state.draft}\n${prompt}` : prompt);
    useAppStore.setState({ settingsOpen: false, skillsMarketplaceOpen: false, skillsMarketplaceReturnTarget: "app", skillsMarketplaceReturnSettingsTab: null });
    const chat = state.panelSlots.find(slot => slot.kind === "chat");
    if (chat) {
      const maximized = state.panelSlots.find(slot => slot.maximized && slot.id !== chat.id);
      if (maximized) state.togglePanelMaximized(maximized.id);
      state.focusPanel(chat.id);
    } else state.addPanel({ id: "main-chat", kind: "chat", label: t("对话") });
    window.requestAnimationFrame(() => window.dispatchEvent(new Event("composer:focus")));
  };
  const requestedPluginId = useAppStore(state => state.skillsMarketplaceSelectedPluginId);
  const fromComputerUse = useAppStore(state => {
    if (!catalog || state.skillsMarketplaceReturnTarget !== "settings" || state.skillsMarketplaceReturnSettingsTab !== "computerUse") return false;
    // The directory retains its Escape destination. A later card click is a new route.
    const { roots, activeRoot } = state.pageNavigation;
    const history = roots[activeRoot];
    const previous = history?.entries[history.index - 1];
    return !previous || (previous.kind === "settings" && previous.tab === "computerUse");
  });
  const [pendingDeepLink, setPendingDeepLink] = useState<PluginDeepLinkIntent | null>(null);
  const [runtimeWarnings, setRuntimeWarnings] = useState<string[]>([]);
  const detailRef = useRef<HTMLElement>(null);
  const installButtonRef = useRef<HTMLButtonElement>(null);
  const detailTrigger = useRef<HTMLElement | null>(null);
  const openDetail = (next: NonNullable<typeof detail>) => {
    detailTrigger.current = document.activeElement as HTMLElement;
    setDetail(next);
    if (catalog) useAppStore.setState({ skillsMarketplaceSelectedPluginId: next.id });
  };
  useEffect(() => {
    // The retained settings tab and inactive directory must not consume
    // navigation that belongs to the visible plugin catalog.
    if (!active || !catalog) return;
    const initial = consumePendingPluginDeepLink();
    if (initial) setPendingDeepLink(initial);
    const onPluginDeepLink = (event: Event) => {
      const detail = (event as CustomEvent<PluginDeepLinkIntent>).detail;
      consumePendingPluginDeepLink();
      if (detail) setPendingDeepLink(detail);
    };
    window.addEventListener("plugins:deep-link", onPluginDeepLink);
    return () => window.removeEventListener("plugins:deep-link", onPluginDeepLink);
  }, [active, catalog]);
  useEffect(() => {
    if (!active || !pendingDeepLink) return;
    const intent = pendingDeepLink;
    if (catalog && (intent.mode === "personal" || intent.marketplacePath)) {
      setDirectory("personal");
    }
    const currentHostId = runtime()?.remoteHost?.id ?? "local";
    if (intent.hostId && intent.hostId !== currentHostId) {
      pushToast(
        locale === "en-US"
          ? `This window is connected to a different host than ${intent.hostId}. Switch host to continue.`
          : `当前窗口连接的主机与深链目标主机不一致（${intent.hostId}），请切换主机后继续。`,
        "warning",
      );
      setPendingDeepLink(null);
      return;
    }
    // Codex 49173 WqgS.a and 92353.6a8b8f8ed8.js consume the search
    // parameter once, leaving a normal editable catalog query.
    if (catalog && intent.search !== undefined) {
      setDirectory("public");
      setQuery(intent.search.trim());
      setDetail(null);
      setSkillDetailPath(null);
      setCatalogSkillDetail(null);
      setPendingDeepLink(null);
      return;
    }
    if (intent.marketplacePath && marketplacesLoaded) {
      const exists = marketplaces.some((source) =>
        source.name === intent.marketplace
        || source.materialized_path === intent.marketplacePath
        || source.source?.path === intent.marketplacePath,
      );
      if (!exists) {
        setMarketplaceDialogOpen(true);
        setPendingDeepLink(null);
        return;
      }
    }
    if (intent.pluginId && marketplacesLoaded) {
      const targetId = intent.pluginId;
      const installed = plugins.find((plugin) => (plugin.id || plugin.name) === targetId);
      if (installed) {
        openDetail({ id: installed.id || installed.name, installed });
        setPendingDeepLink(null);
        return;
      }
      for (const source of marketplaces) {
        if (intent.marketplace && source.name !== intent.marketplace) continue;
        const entry = source.plugins.find((plugin) => plugin.id === targetId || plugin.name === targetId);
        if (entry) {
          openDetail({ id: entry.id, catalog: entry, source });
          if (intent.action === "install") {
            window.requestAnimationFrame(() => installButtonRef.current?.focus());
          }
          setPendingDeepLink(null);
          return;
        }
      }
      setPendingDeepLink(null);
      return;
    }
    if (!intent.pluginId && !intent.marketplacePath) {
      setPendingDeepLink(null);
    }
  }, [active, catalog, pendingDeepLink, marketplacesLoaded, marketplaces, plugins]);
  useEffect(() => {
    if (!catalog || !active) return;
    if (!requestedPluginId) { setDetail(null); return; }
    if (detail?.id === requestedPluginId) return;
    const installed = plugins.find(plugin => (plugin.id || plugin.name) === requestedPluginId);
    if (installed) {
      openDetail({ id: requestedPluginId, installed });
      return;
    }
    for (const source of marketplaces) {
      const entry = source.plugins.find(plugin => plugin.id === requestedPluginId);
      if (entry) {
        openDetail({ id: requestedPluginId, catalog: entry, source });
        return;
      }
    }
    if (!loading && marketplacesLoaded && !marketplacesLoading) {
      setDetail(null);
    }
  }, [catalog, active, requestedPluginId, detail?.id, plugins, marketplaces, loading, marketplacesLoaded, marketplacesLoading]);
  const closeDetail = () => {
    const workspace = detailRef.current?.closest<HTMLElement>("main.skills-workspace:not([hidden])") ?? null;
    setDetail(null);
    if (catalog) useAppStore.setState({ skillsMarketplaceSelectedPluginId: null });
    window.requestAnimationFrame(() => {
      const target = detailTrigger.current;
      if (target && document.body.contains(target) && !target.closest("[hidden]")) {
        target.focus();
        return;
      }
      workspace?.focus();
    });
  };
  const returnToDirectory = () => {
    useAppStore.setState({ skillsMarketplaceSelectedPluginId: null, skillsMarketplaceSelectedCategoryId: null });
    closeDetail();
  };
  const selectDirectory = (next: PluginDirectoryTab) => {
    setDirectory(next);
    useAppStore.setState({ skillsMarketplaceSelectedCategoryId: null });
  };
  useEffect(() => { if (active && detail) detailRef.current?.focus(); }, [active, detail]);
  useEffect(() => { if (isPluginSourcesTarget(searchTarget, t)) setMarketplaceDialogOpen(true); }, [searchTarget, t]);
  useEffect(() => { if (marketplaceRequest > 0) setMarketplaceDialogOpen(true); }, [marketplaceRequest]);
  useEffect(() => {
    if (catalog && active && selectedCategoryId !== null) setQuery("");
  }, [catalog, active, selectedCategoryId]);
  useEffect(() => {
    if (catalog && active && selectedCategoryId !== null && marketplaces.some(source =>
      source.name === selectedCategoryId && (source.directory ?? "personal") === "personal")) setDirectory("personal");
  }, [catalog, active, selectedCategoryId, marketplaces]);

  const loadMarketplaces = useCallback(async () => {
    marketplaceRequestRef.current?.abort();
    const controller = new AbortController();
    marketplaceRequestRef.current = controller;
    setMarketplaceError("");
    setMarketplacesLoading(true);
    try {
      const workspaceRoot = useAppStore.getState().workingDirectory;
      const query = new URLSearchParams({ workspace_root: workspaceRoot });
      const response = await fetchWithTimeout(`${apiBase()}/api/plugins/marketplaces?${query}`, { cache: "no-store", headers: authHeaders(), signal: controller.signal });
      await requireSuccessfulResponse(response, t("插件来源加载失败"));
      const payload = await response.json() as { marketplaces?: PluginMarketplace[] } | null;
      if (!controller.signal.aborted && workspaceRootsEqual(workspaceRoot, useAppStore.getState().workingDirectory)) {
        const nextMarketplaces = normalizeMarketplaces(payload?.marketplaces);
        setMarketplaces(nextMarketplaces);
        setMarketplacesLoaded(true);
        onMarketplacesChange?.(nextMarketplaces.filter(source => !source.isBuiltIn && source.isConfigured !== false).length);
        return true;
      }
    } catch (error) {
      if (!controller.signal.aborted) setMarketplaceError(operationError(error));
      return false;
    } finally {
      if (!controller.signal.aborted) setMarketplacesLoading(false);
    }
  }, [onMarketplacesChange]);
  useEffect(() => () => marketplaceRequestRef.current?.abort(), []);

  const beginOperation = useCallback((operation: Exclude<PluginOperation, "">): boolean => {
    if (operationRef.current) return false;
    operationRef.current = operation;
    setActiveOperation(operation);
    return true;
  }, []);

  const endOperation = useCallback((operation: Exclude<PluginOperation, "">) => {
    if (operationRef.current !== operation) return;
    operationRef.current = "";
    setActiveOperation("");
  }, []);

  const readPluginSettings = useCallback((workspaceRoot: string) => {
    const query = new URLSearchParams({ workspace_root: workspaceRoot });
    return fetchJsonWithStartupRetry<PluginSettingsPayload>(`${apiBase()}/api/plugins?${query}`, {
      cache: "no-store", headers: authHeaders(),
    });
  }, []);

  const applyMutationPayload = async (payload: PluginSettingsPayload, owner: ExtensionSettingsOwner) => {
    publishExtensionSettingsChange("plugins", owner, loadSeqRef);
    publishExtensionSettingsChange("skills", owner, loadSeqRef);
    const state = useAppStore.getState();
    if (extensionSettingsOwnerMatches(owner) && state.activeConversationDraftId) {
      void invalidateConversationDraftSelection(state.activeConversationDraftId);
    }
    // User-level writes affect whichever project is visible when they commit.
    const workspaceRoot = useAppStore.getState().workingDirectory;
    const ownsView = () => workspaceRootsEqual(workspaceRoot, useAppStore.getState().workingDirectory);
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError("");
    setRuntimeWarnings(payload?.runtime_refresh?.ok === false ? (Array.isArray(payload.runtime_refresh.warnings) ? payload.runtime_refresh.warnings : [t("运行时尚未完成插件加载，请刷新后查看组件状态。")]) : []);
    try {
      const scopedPayload = await readPluginSettings(workspaceRoot);
      const updatedPlugins = normalizePlugins(scopedPayload?.plugins, scopedPayload?.plugins_enabled);
      if (loadSeqRef.current === seq && ownsView()) {
        setPlugins(updatedPlugins);
        onPluginsChange?.(updatedPlugins.length);
      }
      return { plugins: updatedPlugins, workspaceRoot };
    } catch (error) {
      if (loadSeqRef.current === seq && ownsView()) setLoadError(formatSettingsLoadError(error));
      throw error;
    } finally {
      if (loadSeqRef.current === seq && ownsView()) setLoading(false);
    }
  };

  const refresh = useCallback(async (options: { showToast?: boolean } = {}) => {
    const workspaceRoot = useAppStore.getState().workingDirectory;
    const seq = loadSeqRef.current + 1;
    loadSeqRef.current = seq;
    setLoading(true);
    setLoadError("");
    try {
      const payload = await readPluginSettings(workspaceRoot);
      if (loadSeqRef.current !== seq || !workspaceRootsEqual(workspaceRoot, useAppStore.getState().workingDirectory)) return;
      const inventory = normalizePlugins(payload?.plugins, payload?.plugins_enabled);
      setPlugins(inventory);
      onPluginsChange?.(inventory.length);
      setRuntimeWarnings(payload?.runtime_refresh?.ok === false ? (Array.isArray(payload.runtime_refresh.warnings) ? payload.runtime_refresh.warnings : [t("运行时尚未完成插件加载，请刷新后查看组件状态。")]) : []);
      if (options.showToast) pushToast(t("插件列表已刷新"), "success");
    } catch (error) {
      if (loadSeqRef.current !== seq || !workspaceRootsEqual(workspaceRoot, useAppStore.getState().workingDirectory)) return;
      const message = formatSettingsLoadError(error);
      setLoadError(message);
      if (options.showToast) pushToast(t("插件设置加载失败：{message}", { message }), "error");
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, [readPluginSettings, workingDirectory, onPluginsChange]);

  useEffect(() => {
    setPlugins([]); setMarketplaces([]); setMarketplacesLoaded(false); setMarketplaceError(""); setDetail(null); setRuntimeWarnings([]);
  }, [workingDirectory]);

  useEffect(() => {
    if (effectiveLoadInventory) { void refresh(); void loadMarketplaces(); }
    return () => marketplaceRequestRef.current?.abort();
  }, [effectiveLoadInventory, refresh, loadMarketplaces]);
  useEffect(() => {
    if (!effectiveLoadInventory) return;
    return subscribeExtensionSettingsChanges("plugins", loadSeqRef, () => { void refresh(); });
  }, [effectiveLoadInventory, refresh]);
  useEffect(() => {
    if (!effectiveLoadInventory) return;
    return subscribeExtensionSettingsChanges("marketplaces", marketplaceRequestRef, () => { void loadMarketplaces(); });
  }, [effectiveLoadInventory, loadMarketplaces]);
  useEffect(() => { if (!effectiveActive) setAddMenu(null); }, [effectiveActive]);

  const setPluginEnabled = async (plugin: PluginEntry, enabled: boolean) => {
    if (plugin.policy_managed || plugin.user_config_writable === false || plugin.feature_disabled) return;
    if (!beginOperation("state")) return;
    const owner = captureExtensionSettingsOwner();
    const pluginKey = plugin.id || plugin.name;
    setSavingName(pluginKey);
    let committed = false;
    try {
      const response = await fetchWithTimeout(
        `${apiBase()}/api/plugins/${encodeURIComponent(pluginKey)}/state`,
        {
          method: "PUT",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ enabled, workspace_root: workingDirectory }),
        },
        {
          timeoutMs: LONG_HTTP_TIMEOUT_MS,
          timeoutMessage: t(enabled ? "启用插件超时，请重试。" : "停用插件超时，请重试。"),
        },
      );
      await requireSuccessfulResponse(response, t(enabled ? "启用插件失败" : "停用插件失败"));
      committed = true;
      const payload = await response.json() as PluginSettingsPayload;
      const runtimeReady = reportRuntimeRefresh(payload);
      sendClientCommand({ type: "skills.list" }, { silent: true });
      sendClientCommand({ type: "mcp.list" }, { silent: true });
      sendClientCommand({ type: "runtime.capabilities.inspect", source: "settings.plugins" }, { silent: true });
      const inventory = await applyMutationPayload(payload, owner);
      const updated = inventory.plugins.find((item) => (item.id || item.name) === pluginKey)!;
      if (runtimeReady && !workspaceRootsEqual(inventory.workspaceRoot, workingDirectory)) {
        pushToast(`${t("已保存")} · ${plugin.name}`, "success");
      } else if (runtimeReady && updated.enabled !== enabled) {
        const detail = pluginErrorText(updated) || t("请检查插件依赖与策略");
        pushToast(t(enabled ? "插件设置已保存，但尚未启用：{detail}" : "插件设置已保存，但尚未停用：{detail}", { detail }), "warning");
      } else if (runtimeReady) pushToast(t(enabled ? "已启用插件：{name}" : "已停用插件：{name}", { name: plugin.name }), "success");
    } catch (error) {
      pushToast(t(committed ? "插件设置已保存，但状态刷新失败：{message}" : "插件更新失败：{message}", { message: operationError(error) }), committed ? "warning" : "error");
    } finally {
      setSavingName("");
      endOperation("state");
    }
  };

  const confirmAndRemovePlugin = async (plugin: PluginEntry) => {
    if (!plugin.managed || plugin.policy_managed) return;
    const displayName = plugin.displayName || plugin.name;
    const confirmed = await showConfirm({
      title: isEn ? `Uninstall "${displayName}"?` : `卸载插件“${displayName}”？`,
      message: isEn
        ? "This removes the plugin files and disables its bundled skills, MCP servers, and hooks."
        : "卸载后将移除该插件文件，并停用其包含的技能、MCP 服务器与钩子。",
      confirmLabel: t("卸载插件"),
      danger: true,
    });
    if (!confirmed) return;
    await removePlugin(plugin);
  };

  const removePlugin = async (plugin: PluginEntry) => {
    if (!plugin.managed || plugin.policy_managed) return;
    if (!beginOperation("remove")) return;
    const owner = captureExtensionSettingsOwner();
    const pluginKey = plugin.id || plugin.name;
    setSavingName(pluginKey);
    let committed = false;
    try {
      const response = await fetchWithTimeout(
        `${apiBase()}/api/plugins/${encodeURIComponent(pluginKey)}?${new URLSearchParams({ workspace_root: workingDirectory })}`,
        {
          method: "DELETE",
          headers: authHeaders(),
        },
        {
          timeoutMs: LONG_HTTP_TIMEOUT_MS,
          timeoutMessage: t("卸载插件超时，请重试。"),
        },
      );
      await requireSuccessfulResponse(response, t("卸载插件失败"));
      committed = true;
      const payload = await response.json() as PluginSettingsPayload;
      const runtimeReady = reportRuntimeRefresh(payload);
      sendClientCommand({ type: "skills.list" }, { silent: true });
      sendClientCommand({ type: "mcp.list" }, { silent: true });
      await applyMutationPayload(payload, owner);
      setDetail((current) => (current?.id === pluginKey ? null : current));
      setOnboardingCard((current) => ((current?.plugin.id || current?.plugin.name) === pluginKey ? null : current));
      if (runtimeReady) pushToast(t("已卸载插件：{name}", { name: plugin.name }), "success");
    } catch (error) {
      pushToast(t(committed ? "插件已卸载，但状态刷新失败：{message}" : "插件卸载失败：{message}", { message: operationError(error) }), committed ? "warning" : "error");
    } finally {
      setSavingName("");
      endOperation("remove");
    }
  };

  const importPluginArchive = async (mode: "folder" | "archive" = "folder") => {
    if (hostMismatch) return;
    if (!beginOperation("import")) return;
    const owner = captureExtensionSettingsOwner();
    try {
      let sourcePath: string | null = null;
      if (mode === "archive") {
        const pickFiles = isDesktop() ? desktop()?.attachments?.pickFiles : undefined;
        if (typeof pickFiles === "function") {
          const picked = await pickFiles(isEn ? "Select plugin .zip archive" : "选择插件 .zip 压缩包");
          sourcePath = picked?.find((item) => item.kind === "file" && item.path)?.path ?? null;
        } else {
          sourcePath = await showPrompt({
            title: isEn ? "Import plugin .zip archive" : "导入插件 .zip 压缩包",
            message: isEn
              ? "Enter the local .zip plugin archive path on the backend host."
              : "输入后端所在主机上的本地 .zip 插件压缩包路径。",
            placeholder: isEn ? "/path/to/plugin.zip" : "/path/to/plugin.zip",
            confirmLabel: isEn ? "Import" : "导入",
          });
        }
      } else {
        sourcePath = isDesktop()
          ? await pickDirectory()
          : await showPrompt({
              title: isEn ? "Import plugin folder" : "导入插件文件夹",
              message: isEn
                ? "Enter the local plugin folder or .zip archive path on the backend host."
                : "输入后端所在主机上的本地插件文件夹或 .zip 压缩包路径。",
              placeholder: isEn ? "/path/to/plugin or /path/to/plugin.zip" : "包含 plugin.json 的文件夹或 .zip 路径",
              confirmLabel: isEn ? "Import" : "导入",
            });
      }
      const trimmed = sourcePath?.trim();
      if (!trimmed) return;
      const postImport = (overwrite: boolean) => fetchWithTimeout(`${apiBase()}/api/plugins/import`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ source_path: trimmed, overwrite, marketplace: "local" }),
      }, { timeoutMs: LONG_HTTP_TIMEOUT_MS, timeoutMessage: isEn ? "Plugin import timed out." : "插件导入超时，请刷新查看状态。" });

      let response = await postImport(false);
      if (response.status === 409) {
        const confirmed = await showConfirm({
          title: isEn ? "Overwrite existing plugin?" : "覆盖已存在的插件？",
          message: isEn
            ? "A plugin with this identity is already installed. Overwrite it with the imported package?"
            : "已安装相同标识的插件。确认使用导入的插件包覆盖现有版本吗？",
          confirmLabel: isEn ? "Overwrite" : "覆盖导入",
          danger: true,
        });
        if (!confirmed) return;
        response = await postImport(true);
      }
      await requireSuccessfulResponse(response, isEn ? "Failed to import plugin" : "导入插件失败");
      const payload = await response.json() as PluginSettingsPayload;
      const ready = reportRuntimeRefresh(payload);
      sendClientCommand({ type: "skills.list" }, { silent: true });
      sendClientCommand({ type: "mcp.list" }, { silent: true });
      sendClientCommand({ type: "runtime.capabilities.inspect", source: "plugins.import" }, { silent: true });
      await applyMutationPayload(payload, owner);
      if (ready) pushToast(isEn ? "Plugin imported successfully" : "已导入本地插件", "success");
    } catch (error) {
      pushToast(isEn ? `Plugin import failed: ${operationError(error)}` : `导入插件失败：${operationError(error)}`, "error");
    } finally {
      endOperation("import");
    }
  };
  const lastImportSeqRef = useRef(0);
  useEffect(() => {
    if (!importRequest || importRequest.seq <= lastImportSeqRef.current || hostMismatch) return;
    lastImportSeqRef.current = importRequest.seq;
    void importPluginArchive(importRequest.mode);
  }, [importRequest, hostMismatch]);

  const packagePluginArchive = async (plugin: PluginEntry) => {
    if (hostMismatch) return;
    if (!beginOperation("package")) return;
    const pluginKey = plugin.id || plugin.name;
    setSavingName(pluginKey);
    try {
      const response = await fetchWithTimeout(`${apiBase()}/api/plugins/package`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ source_path: plugin.path }),
      }, { timeoutMs: LONG_HTTP_TIMEOUT_MS, timeoutMessage: isEn ? "Plugin packaging timed out." : "插件打包导出超时。" });
      await requireSuccessfulResponse(response, isEn ? "Failed to export plugin ZIP" : "导出插件 ZIP 失败");
      const payload = await response.json() as {
        package?: { name?: string; path?: string; file_count?: number; total_bytes?: number };
        archive_path?: string;
        path?: string;
        output_path?: string;
      };
      const archivePath = payload.package?.path || payload.archive_path || payload.output_path || payload.path || "";
      pushToast(
        archivePath
          ? (isEn ? `Exported plugin ZIP: ${archivePath}` : `已导出插件 ZIP：${archivePath}`)
          : (isEn ? "Exported plugin ZIP archive" : "已导出插件 ZIP 压缩包"),
        "success",
      );
      if (archivePath && isDesktop()) {
        void desktop()?.revealPath?.(archivePath);
      }
    } catch (error) {
      pushToast(isEn ? `Export ZIP failed: ${operationError(error)}` : `导出插件 ZIP 失败：${operationError(error)}`, "error");
    } finally {
      setSavingName("");
      endOperation("package");
    }
  };

  const upgradeInstalledPlugin = async (plugin: PluginEntry) => {
    if (!plugin.marketplace) return;
    if (!beginOperation("install")) return;
    const owner = captureExtensionSettingsOwner();
    const pluginKey = plugin.id || plugin.name;
    setSavingName(pluginKey);
    try {
      const response = await fetchWithTimeout(`${apiBase()}/api/plugins/install`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          plugin_name: plugin.name,
          marketplace: plugin.marketplace,
          overwrite: true,
          refresh_marketplace: true,
          workspace_root: workingDirectory,
        }),
      }, { timeoutMs: LONG_HTTP_TIMEOUT_MS, timeoutMessage: isEn ? "Plugin upgrade timed out." : "插件升级超时，请刷新查看状态。" });
      await requireSuccessfulResponse(response, isEn ? "Failed to upgrade plugin" : "升级插件失败");
      const payload = await response.json() as PluginSettingsPayload;
      const ready = reportRuntimeRefresh(payload);
      sendClientCommand({ type: "skills.list" }, { silent: true });
      sendClientCommand({ type: "mcp.list" }, { silent: true });
      sendClientCommand({ type: "runtime.capabilities.inspect", source: "plugins.upgrade" }, { silent: true });
      await applyMutationPayload(payload, owner);
      if (ready) pushToast(isEn ? `Upgraded plugin: ${plugin.displayName || plugin.name}` : `已更新插件：${plugin.displayName || plugin.name}`, "success");
    } catch (error) {
      pushToast(isEn ? `Plugin upgrade failed: ${operationError(error)}` : `升级插件失败：${operationError(error)}`, "error");
    } finally {
      setSavingName("");
      endOperation("install");
    }
  };

  const busy = Boolean(activeOperation) || loading;
  const q = (search ?? query).trim().toLocaleLowerCase();
  const filteredPlugins = useMemo(() => plugins.filter((plugin) => !q || `${plugin.id || ""} ${plugin.name} ${plugin.displayName || ""} ${plugin.description || ""}`.toLocaleLowerCase().includes(q)), [plugins, q]);
  const installedPluginIds = useMemo(() => new Set(plugins.map(plugin => plugin.id || plugin.name)), [plugins]);
  const workspaceSource = useMemo(
    () => marketplaces.find(source => source.directory === "workspace" || source.organization?.structure === "workspace"),
    [marketplaces],
  );
  const hasWorkspaceDirectory = directory === "workspace" || Boolean(workspaceSource);
  const hasTeamsDirectory = useMemo(() => (
    directory === "teams"
    || marketplaces.some(source => source.directory === "teams" && ((Array.isArray(source.plugins) ? source.plugins.length : 0) > 0 || Boolean(source.error)))
    || (Boolean(workspaceSource) && marketplaces.some(source =>
      (Array.isArray(source.teams) && source.teams.length > 0)
      || (Array.isArray(source.plugins) ? source.plugins : []).slice(0, 50).some(plugin => Array.isArray(plugin.teams) && plugin.teams.length > 0)))
  ), [directory, marketplaces, workspaceSource]);
  const workspaceTabLabel = workspaceSource?.workspaceName?.trim()
    || workspaceSource?.organization?.name?.trim()
    || (workspaceSource?.directory === "workspace" ? workspaceSource.interface?.displayName?.trim() : "")
    || t("工作区");
  // 49173 92353.t2 → tW: without a category, public and personal use
  // the cross-directory search. Workspace and team searches stay scoped.
  const searchAll = catalog && !!q && !selectedCategoryId && (directory === "public" || directory === "personal");
  const directorySources = useMemo(() => searchAll ? marketplaces : marketplaces.filter(source => {
    if (directory === "workspace") return source.directory === "workspace" || source.organization?.structure === "workspace";
    if (directory === "teams") {
      return source.directory === "teams"
        || (Array.isArray(source.teams) && source.teams.length > 0)
        || (Array.isArray(source.plugins) ? source.plugins : []).some(plugin => Array.isArray(plugin.teams) && plugin.teams.length > 0);
    }
    return (source.directory ?? "personal") === directory;
  }), [marketplaces, directory, searchAll]);
  const directoryTabs = useMemo<readonly PluginDirectoryTab[]>(() => {
    const showPersonal = directory === "personal" || !marketplacesLoaded || marketplaces.some(source => (source.directory ?? "personal") === "personal" && ((Array.isArray(source.plugins) ? source.plugins.length : 0) > 0 || Boolean(source.error)));
    const tabs: PluginDirectoryTab[] = ["public"];
    if (hasWorkspaceDirectory) tabs.push("workspace");
    if (hasTeamsDirectory) tabs.push("teams");
    if (showPersonal) tabs.push("personal");
    return tabs;
  }, [directory, marketplaces, marketplacesLoaded, hasWorkspaceDirectory, hasTeamsDirectory]);
  const catalogSections = useMemo(() => {
    const sections = new Map<string, { title: string; items: { plugin: CatalogPlugin; source: PluginMarketplace }[] }>();
    for (const source of directorySources) {
      const sourcePlugins = Array.isArray(source.plugins) ? source.plugins : [];
      const pluginsForDirectory = directory === "teams" && source.directory !== "teams" && !(Array.isArray(source.teams) && source.teams.length > 0)
        ? sourcePlugins.filter(plugin => Array.isArray(plugin.teams) && plugin.teams.length > 0)
        : sourcePlugins;
      for (const plugin of pluginsForDirectory) {
        const title = directory === "personal" ? marketplaceName(source) : plugin.interface?.category || plugin.category || marketplaceName(source);
        const key = directory === "personal" ? source.name : title;
        let section = sections.get(key);
        if (!section) { section = { title, items: [] }; sections.set(key, section); }
        section.items.push({ plugin, source });
      }
    }
    return Array.from(sections, ([id, section]) => ({ id, ...section }));
  }, [directorySources, directory]);
  const selectedCategory = catalogSections.find(section => section.id === selectedCategoryId);
  const visibleCatalogSections = selectedCategoryId === null ? catalogSections : catalogSections.filter(section => section.id === selectedCategoryId);
  const catalogItems = visibleCatalogSections.flatMap(section => section.items).filter(({ plugin, source }) => !q || [
    plugin.name, plugin.description, plugin.interface?.displayName, plugin.interface?.shortDescription,
    plugin.interface?.category, plugin.category, marketplaceName(source),
  ].filter(Boolean).join(" ").toLocaleLowerCase().includes(q));
  const selectedMarketplace = directory === "personal" ? directorySources.find(source => source.name === selectedCategoryId) : undefined;
  const categoryTitle = selectedCategory?.title || (selectedMarketplace ? marketplaceName(selectedMarketplace) : undefined);
  const catalogOrigin = (source: PluginMarketplace) => {
    const sourceKind = source.source?.source;
    const Icon = sourceKind === "git" || sourceKind === "github" ? GitBranch
      : ["directory", "local", "file"].includes(sourceKind || "") ? Folder : null;
    return Icon && <span className="plugin-catalog-origin" role="img" aria-label={marketplaceName(source)} title={marketplaceName(source)}><Icon size={16} aria-hidden="true" /></span>;
  };
  const catalogLogo = (plugin: CatalogPlugin, size: number) => {
    const asset = resolvedTheme === "dark" ? plugin.iconDarkAsset || plugin.iconAsset : plugin.iconAsset;
    if (asset) return <img className="plugin-catalog-asset" src={new URL(asset, document.baseURI).href} width={size} height={size} alt="" />;
    const variant = resolvedTheme === "dark" && plugin.iconVariants?.includes("logo-dark") ? "logo-dark" : plugin.iconVariant;
    const localIcon = plugin.path && variant ? pluginAssetResourceUrlWithToken(plugin.path, variant, undefined, workingDirectory) : undefined;
    return <BrandIcon value={plugin.interface?.displayName || plugin.name} inferBrand={false} fallback="plugin" size={size}
      fallbackIcon={<Plugin size={size} aria-hidden="true" />}
      iconUrl={resolvedTheme === "dark" ? plugin.iconDarkUrl || plugin.iconUrl || localIcon : plugin.iconUrl || localIcon} />;
  };
  const pluginLogo = (plugin: PluginEntry, size: number) => {
    return <BrandIcon value={plugin.displayName || plugin.name} inferBrand={false} size={size}
      fallbackIcon={<Plugin size={size} aria-hidden="true" />}
      iconUrl={resolvedTheme === "dark" && plugin.iconVariants?.includes("logo-dark")
        ? pluginAssetResourceUrlWithToken(plugin.path, "logo-dark") : plugin.iconUrl} websiteUrl={plugin.websiteUrl} />;
  };

  const installPlugin = async (plugin: CatalogPlugin, marketplace: string, prompt?: string): Promise<PluginEntry | null> => {
    if (!beginOperation("install")) return null;
    const owner = captureExtensionSettingsOwner();
    const draftOwner = useAppStore.getState();
    const conversationId = draftOwner.conversationId;
    const draftId = draftOwner.activeConversationDraftId;
    setSavingName(plugin.id);
    let committed = false;
    try {
      const response = await fetchWithTimeout(`${apiBase()}/api/plugins/install`, {
        method: "POST", headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ plugin_name: plugin.name, marketplace, refresh_marketplace: false, workspace_root: workingDirectory }),
      }, { timeoutMs: LONG_HTTP_TIMEOUT_MS, timeoutMessage: t("插件安装超时，请刷新查看安装状态。") });
      await requireSuccessfulResponse(response, t("安装插件失败"));
      committed = true;
      const payload = await response.json() as PluginSettingsPayload;
      const ready = reportRuntimeRefresh(payload);
      sendClientCommand({ type: "skills.list" }, { silent: true });
      sendClientCommand({ type: "mcp.list" }, { silent: true });
      sendClientCommand({ type: "runtime.capabilities.inspect", source: "plugins.install" }, { silent: true });
      const inventory = await applyMutationPayload(payload, owner);
      if (ready) pushToast(t("已安装插件：{name}", { name: plugin.name }), "success");
      const current = useAppStore.getState();
      const installed = inventory.plugins.find(item => (item.id || item.name) === plugin.id) ?? null;
      if (ready && prompt && installed?.enabled && extensionSettingsOwnerMatches(owner)
        && workspaceRootsEqual(workingDirectory, inventory.workspaceRoot)
        && current.conversationId === conversationId && current.activeConversationDraftId === draftId) {
        tryPlugin(installed, installed.displayName || plugin.interface?.displayName || plugin.name, prompt);
      } else if (ready && installed) {
        const onboardingSkill = plugin.skill_summaries?.[0]?.name || (installed.skill_count ? plugin.name : "");
        if (onboardingSkill) {
          setOnboardingCard({
            plugin: installed,
            displayName: installed.displayName || plugin.interface?.displayName || plugin.name,
            skillName: onboardingSkill,
          });
        }
      }
      return installed;
    } catch (error) {
      pushToast(t(committed ? "插件已安装，但状态刷新失败：{message}" : "插件安装失败：{message}", { message: operationError(error) }), committed ? "warning" : "error");
      return null;
    } finally {
      setSavingName(""); endOperation("install");
    }
  };

  const renderCatalogPlugin = ({ plugin, source }: { plugin: CatalogPlugin; source: PluginMarketplace }) => {
    const installedEntry = plugins.find((item) => (item.id || item.name) === plugin.id);
    const installed = Boolean(installedEntry) || installedPluginIds.has(plugin.id);
    const title = plugin.interface?.displayName || plugin.name;
    const installing = activeOperation === "install" && savingName === plugin.id;
    return <article className="plugin-discover-row" key={`${source.name}:${plugin.id}`} aria-busy={installing} data-enabled={installedEntry ? installedEntry.enabled : undefined}>
      <button type="button" className="plugin-catalog-open" aria-label={t("查看插件详情 {pluginName}", { pluginName: plugin.id })} onClick={() => openDetail({ id: plugin.id, installed: installedEntry, catalog: plugin, source })}>
        <span className="plugin-catalog-logo">{catalogLogo(plugin, 34)}</span>
        <span className="plugin-catalog-copy">
          <span className="plugin-catalog-title">
            <span>{title}</span>
            {catalogOrigin(source)}
            {installedEntry && !installedEntry.enabled && (
              <span data-testid={`plugin-catalog-disabled-badge-${plugin.id}`} style={{ fontSize: 11, color: "var(--text-muted)", marginLeft: 4 }}>
                {t("已停用")}
              </span>
            )}
          </span>
          <span className="plugin-catalog-description" title={plugin.load_error || plugin.installation?.reason || plugin.description}>{plugin.load_error || plugin.interface?.shortDescription || plugin.description}</span>
        </span>
      </button>
      <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
        <button type="button" className="plugin-catalog-install skills-icon-button" disabled={busy || installed || Boolean(plugin.load_error) || plugin.installation?.available === false}
          title={plugin.installation?.reason || plugin.load_error || (installed ? t("已安装") : t("安装插件"))}
          onClick={() => setInstallModalTarget({ plugin, source })} aria-label={t("安装插件 {pluginName}", { pluginName: plugin.id })}>{installing ? <LoaderCircle className="settings-spin" /> : installed ? <Check /> : <Plus />}</button>
        {installedEntry && (
          <button
            type="button"
            className="skills-icon-button"
            data-testid={`plugin-card-actions-${plugin.id}`}
            aria-label={isEn ? `Plugin actions ${plugin.id}` : `插件操作 ${plugin.id}`}
            aria-haspopup="menu"
            aria-expanded={cardMenu?.plugin.id === installedEntry.id && cardMenu?.plugin.name === installedEntry.name}
            disabled={busy}
            onClick={(event) => {
              event.stopPropagation();
              const anchor = event.currentTarget;
              setCardMenu((prev) => ((prev?.plugin.id || prev?.plugin.name) === (installedEntry.id || installedEntry.name) ? null : { plugin: installedEntry, anchor }));
            }}
          >
            <MoreHorizontal size={16} />
          </button>
        )}
      </div>
    </article>;
  };

  const upgradeMarketplace = async (name: string) => {
    if (!beginOperation("marketplace")) return;
    const owner = captureExtensionSettingsOwner();
    setUpgradingMarketplace(name);
    try {
      const query = new URLSearchParams({ workspace_root: workingDirectory });
      const response = await fetchWithTimeout(`${apiBase()}/api/plugins/marketplaces/${encodeURIComponent(name)}/refresh?${query}`, {
        method: "POST", headers: authHeaders({ "content-type": "application/json" }),
      }, { timeoutMs: LONG_HTTP_TIMEOUT_MS, timeoutMessage: t("插件来源操作超时，请刷新查看状态。") });
      await requireSuccessfulResponse(response, t("插件来源更新失败"));
      publishExtensionSettingsChange("marketplaces", owner, marketplaceRequestRef);
      const reloaded = await loadMarketplaces();
      if (reloaded) pushToast(t("插件目录已同步"), "success");
      else pushToast(t("插件市场已更新，但目录刷新失败。"), "warning");
    } catch (error) {
      pushToast(operationError(error), "error");
    } finally {
      setUpgradingMarketplace("");
      endOperation("marketplace");
    }
  };

  const addMarketplace = async (params: MarketplaceAddParams) => {
    const owner = captureExtensionSettingsOwner();
    const response = await fetchWithTimeout(`${apiBase()}/api/plugins/marketplaces`, {
      method: "POST", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify({ ...params, workspace_root: workingDirectory }),
    }, { timeoutMs: LONG_HTTP_TIMEOUT_MS, timeoutMessage: t("添加插件市场超时，请刷新查看状态。") });
    await requireSuccessfulResponse(response, t("添加插件市场失败"));
    const payload = await response.json() as { marketplace?: PluginMarketplace; already_added?: boolean } | null;
    const addedMarketplace = payload?.marketplace;
    publishExtensionSettingsChange("marketplaces", owner, marketplaceRequestRef);
    const reloaded = await loadMarketplaces();
    if (!addedMarketplace?.name) {
      if (!reloaded) pushToast(t("插件市场已添加，但目录刷新失败。"), "warning");
      return;
    }
    if (reloaded) pushToast(t(payload?.already_added ? "已添加过插件市场：{name}" : "已添加插件市场：{name}", { name: addedMarketplace.name }), "success");
    else pushToast(t("插件市场已添加，但目录刷新失败。"), "warning");
    if (!extensionSettingsOwnerMatches(owner) || !workspaceRootsEqual(workingDirectory, useAppStore.getState().workingDirectory)) return;
    setQuery("");
    setDetail(null);
    if (catalog) setDirectory("personal");
    else if (!useAppStore.getState().skillsMarketplaceOpen) useAppStore.getState().toggleSkillsMarketplace("settings", "plugins");
    useAppStore.setState({ skillsMarketplaceTab: "plugins", skillsMarketplaceSelectedPluginId: null,
      skillsMarketplaceSelectedCategoryId: addedMarketplace.name });
  };

  const loadMarketplacePlugins = useCallback(async (name: string, signal: AbortSignal) => {
    const target = removingMarketplace!;
    const query = new URLSearchParams({ workspace_root: target.workspaceRoot });
    const response = await fetchWithTimeout(`${target.api}/api/plugins?${query}`, { cache: "no-store", headers: target.headers, signal });
    await requireSuccessfulResponse(response, t("无法加载已安装插件"));
    const payload = await response.json() as PluginSettingsPayload;
    return normalizePlugins(payload?.plugins, payload?.plugins_enabled).filter(plugin => plugin.marketplace?.toLocaleLowerCase() === name.toLocaleLowerCase());
  }, [removingMarketplace]);

  const uninstallMarketplacePlugin = async (plugin: PluginEntry) => {
    const target = removingMarketplace!;
    const response = await fetchWithTimeout(`${target.api}/api/plugins/${encodeURIComponent(plugin.id || plugin.name)}?${new URLSearchParams({ workspace_root: target.workspaceRoot })}`, {
      method: "DELETE", headers: target.headers,
    }, { timeoutMs: LONG_HTTP_TIMEOUT_MS, timeoutMessage: t("卸载插件超时，请重试。") });
    await requireSuccessfulResponse(response, t("卸载插件失败"));
    const payload = await response.json() as PluginSettingsPayload;
    if (removalOwnerActive(target)) {
      const owner = { base: target.api, token: new Headers(target.headers).get("X-MiniCode-Token") || "" };
      void applyMutationPayload(payload, owner).catch(error => {
        pushToast(t("插件已卸载，但状态刷新失败：{message}", { message: operationError(error) }), "warning");
      });
      sendClientCommand({ type: "skills.list" }, { silent: true });
      sendClientCommand({ type: "mcp.list" }, { silent: true });
    }
    return runtimeErrors(payload);
  };

  const refreshMarketplaceRuntime = async () => {
    const target = removingMarketplace!;
    const response = await fetchWithTimeout(`${target.api}/api/plugins/runtime/refresh`, { method: "POST", headers: target.headers }, { timeoutMs: LONG_HTTP_TIMEOUT_MS });
    await requireSuccessfulResponse(response, t("运行时能力刷新失败"));
    const payload = await response.json() as PluginSettingsPayload;
    const errors = runtimeErrors(payload);
    if (errors.length) throw new Error(errors.join("\n"));
  };

  const removeMarketplace = async (source: PluginMarketplace) => {
    const target = removingMarketplace!;
    const query = new URLSearchParams({ workspace_root: target.workspaceRoot });
    const response = await fetchWithTimeout(`${target.api}/api/plugins/marketplaces/${encodeURIComponent(source.name)}?${query}`, { method: "DELETE", headers: target.headers });
    await requireSuccessfulResponse(response, t("移除插件市场失败"));
    const payload = await response.json() as { marketplaces?: PluginMarketplace[] } | null;
    if (removalOwnerActive(target)) {
      if (workspaceRootsEqual(target.workspaceRoot, useAppStore.getState().workingDirectory)) {
        const nextMarketplaces = normalizeMarketplaces(payload?.marketplaces);
        marketplaceRequestRef.current?.abort();
        setMarketplacesLoading(false);
        setMarketplaceError("");
        setMarketplaces(nextMarketplaces);
        onMarketplacesChange?.(nextMarketplaces.filter(entry => !entry.isBuiltIn && entry.isConfigured !== false).length);
      } else {
        await loadMarketplaces();
      }
      publishExtensionSettingsChange("marketplaces", {
        base: target.api, token: new Headers(target.headers).get("X-MiniCode-Token") || "",
      }, marketplaceRequestRef);
    }
    pushToast(t("已移除插件市场：{name}", { name: marketplaceName(source) }), "success");
  };

  if (hostMismatch && selectedHost) {
    return (
      <RemoteHostMismatchCard
        selectedHost={selectedHost}
        windowHost={windowHost}
        locale={locale}
        sectionLabel={isEn ? "plugins" : "插件"}
        onSelectHost={selectHost}
      />
    );
  }

  return (
    <div className={catalog ? "plugins-catalog" : "plugins-settings"} onScroll={catalog ? event => {
      const page = event.currentTarget;
      const header = catalogHeaderRef.current;
      if (!header) return;
      const pageTop = page.getBoundingClientRect().top;
      const headerTop = header.getBoundingClientRect().top;
      setCatalogHeaderScrolled(page.scrollTop > 0 && headerTop <= pageTop + parseFloat(getComputedStyle(header).top));
      header.style.setProperty("--plugin-catalog-header-top-inset", `${Math.max(0, pageTop - headerTop)}px`);
    } : undefined}>
      {managedView === "marketplaces" ? <MarketplaceSettings marketplaces={marketplaces} search={search || ""} loading={marketplacesLoading}
        error={marketplaceError} busy={busy} upgrading={upgradingMarketplace} onRetry={() => void loadMarketplaces()} onUpgrade={source => void upgradeMarketplace(source.name)} onRemove={openMarketplaceRemoval} /> : <>
      {onboardingCard && (
        <div
          className="plugin-detail-issues"
          role="status"
          data-testid="plugin-onboarding-card"
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 12 }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Sparkles size={16} aria-hidden="true" />
            <div>
              <strong>
                {isEn
                  ? `${onboardingCard.displayName} is ready`
                  : `${onboardingCard.displayName} 已准备就绪`}
              </strong>
              <p style={{ margin: "2px 0 0", fontSize: 12 }}>
                {isEn
                  ? `Start a guided setup conversation with the ${onboardingCard.skillName} skill.`
                  : `点击即可使用 ${onboardingCard.skillName} 技能帮助你完成插件配置。`}
              </p>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="plugin-primary-button"
              data-testid="plugin-onboarding-start"
              onClick={() => {
                const card = onboardingCard;
                setOnboardingCard(null);
                const prompt = isEn
                  ? `Help me set up ${card.displayName} using the ${card.skillName} skill`
                  : `用 ${card.skillName} 技能帮助我设置 ${card.displayName}`;
                tryPlugin(card.plugin, card.displayName, prompt);
              }}
            >
              {isEn ? "Set up now" : "开始设置"}
            </button>
            <button
              type="button"
              className="skills-icon-button"
              aria-label={t("关闭")}
              onClick={() => setOnboardingCard(null)}
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}
      {!detail && catalog && active && requestedPluginId && !loading && marketplacesLoaded && !marketplacesLoading && (
        <section className="plugin-detail-page" data-testid="plugin-detail-not-found" role="status" aria-label={isEn ? "Plugin not found" : "未找到插件"}>
          <nav className="plugin-detail-breadcrumb" aria-label={t("插件位置")}>
            <button type="button" className="plugin-detail-back" aria-label={t("返回插件列表")} onClick={returnToDirectory}>{t("插件")}<ChevronRight size={14} /></button>
            <span>{requestedPluginId}</span>
          </nav>
          <div className="plugin-empty">
            <span className="plugin-empty-icon"><Blocks aria-hidden="true" /></span>
            <strong>{isEn ? "Plugin not found" : "未找到插件"}</strong>
            <p>
              {isEn
                ? `Could not find "${requestedPluginId}" in your installed plugins or configured marketplaces.`
                : `在已安装插件与已配置插件市场中未找到 “${requestedPluginId}”。`}
            </p>
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <button type="button" className="plugin-primary-button" onClick={returnToDirectory}>{t("返回插件列表")}</button>
              <button type="button" className="settings-action-button" onClick={() => { void refresh(); void loadMarketplaces(); }}>{t("重试")}</button>
            </div>
          </div>
        </section>
      )}
      {detail && (() => {
        const installed = plugins.find((plugin) => (plugin.id || plugin.name) === detail.id);
        const entry = detail.catalog;
        const name = installed?.displayName || entry?.interface?.displayName || installed?.name || entry?.name || detail.id;
        const rawPrompts = installed?.defaultPrompt ?? entry?.defaultPrompt;
        const starterPrompts = (Array.isArray(rawPrompts) ? rawPrompts : []).map(prompt => prompt.trim()).filter(Boolean);
        const shortDescription = installed?.shortDescription || entry?.interface?.shortDescription || installed?.description || entry?.description;
        const longDescription = installed?.longDescription || entry?.interface?.longDescription || entry?.longDescription || installed?.description || entry?.description;
        const componentSkills = installed ? pluginSkills.filter(skill => skill.source_level === "plugin" && skill.path
          && normalizeWorkspaceRoot(skill.path).startsWith(`${normalizeWorkspaceRoot(installed.path)}/`)) : [];
        const developer = installed?.developerName || entry?.interface?.developerName;
        const category = installed?.category || entry?.interface?.category || entry?.category;
        const capabilities = installed?.capabilities || entry?.interface?.capabilities || entry?.capabilities;
        const version = installed?.version || entry?.version;
        const informationLinks = [
          { label: t("插件网站"), url: installed?.websiteUrl || entry?.interface?.websiteUrl, required: true },
          { label: t("插件隐私政策"), url: installed?.privacyPolicyUrl || entry?.interface?.privacyPolicyUrl },
          { label: t("插件服务条款"), url: installed?.termsOfServiceUrl || entry?.interface?.termsOfServiceUrl },
        ];
        const hasInformation = developer || category || capabilities?.length || version || informationLinks.some(link => link.url);
        const failures = Array.isArray(installed?.load_errors) ? installed.load_errors : (entry?.load_error ? [entry.load_error] : []);
        const mcpPrefix = `plugin:${installed?.id || detail.id}:`;
        const declaredMcp = Array.isArray(installed?.mcp_server_names) ? installed.mcp_server_names : [];
        const componentMcp = mcpServers.filter(server => (server.pluginId === installed?.id && declaredMcp.includes(server.pluginServerName || ""))
          || declaredMcp.some(name => server.name === `${mcpPrefix}${name}`));
        const componentName = (server: typeof mcpServers[number]) => server.pluginServerName || server.name.slice(mcpPrefix.length);
        const observedNames = new Set(componentMcp.map(componentName));
        const missingMcp = declaredMcp.filter(name => !observedNames.has(name));
        const needsLogin = componentMcp.some(server => server.phase === "auth_required" || server.phase === "expired");
        const connectionFailed = componentMcp.some(server => server.phase === "failed" || (server.status === "error" && !needsLogin));
        const disconnected = componentMcp.some(server => server.status === "disconnected" || server.status === "offline");
        const status = failures.length ? t("加载失败") : !installed ? t("尚未安装") : !installed.enabled ? t("已安装 · 已停用") : needsLogin ? t("需要连接或登录")
          : connectionFailed ? t("组件连接出错") : missingMcp.length ? t("组件状态待同步") : disconnected ? t("尚未连接") : t("已启用");
        const mcpStatus = (server: typeof mcpServers[number]) => server.phase === "auth_required" || server.phase === "expired" ? t("需要登录")
          : server.enabled === false || server.phase === "stopped" ? t("已停用")
          : server.phase === "failed" || server.status === "error" ? t("连接出错")
          : server.phase === "connecting" || server.status === "starting" ? t("正在连接")
          : server.phase === "reconnecting" || server.status === "reconnecting" ? t("正在重连")
          : (server.phase || server.status) === "connected" ? t("已连接") : t("尚未连接");
        const openConfiguration = (tab: "connectors" | "skills") => { useAppStore.setState({ skillsMarketplaceOpen: false }); openSettings(tab); };
        const breadcrumb = <nav className="plugin-detail-breadcrumb" aria-label={t("插件位置")}>
          <button type="button" className="plugin-detail-back" aria-label={t("返回插件列表")} onClick={catalog ? returnToDirectory : closeDetail}><span>{t("插件")}</span></button>
          {fromComputerUse ? <>
            <PluginBreadcrumbChevron aria-hidden="true" />
            <button type="button" role="link" className="plugin-detail-back" onClick={() => openSettings("plugins")}><span>{t("设置")}</span></button>
          </> : catalog && categoryTitle && <>
            <PluginBreadcrumbChevron aria-hidden="true" />
            <button type="button" className="plugin-detail-back" onClick={closeDetail}><span>{categoryTitle}</span></button>
          </>}
          <PluginBreadcrumbChevron aria-hidden="true" />
          <span aria-current="page"><span>{name}</span></span>
        </nav>;
        return <section ref={detailRef} tabIndex={-1} className="plugin-detail-page" aria-label={t("插件详情")} onKeyDown={(event) => {
          if (event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); event.stopPropagation(); closeDetail(); }
        }}>
          {catalog && toolbarHost ? active && createPortal(breadcrumb, toolbarHost) : breadcrumb}
          <div className="plugin-detail-heading"><div className="plugin-detail-identity">{installed ? pluginLogo(installed, 48) : entry ? catalogLogo(entry, 48) : null}<div><h2>{name}</h2>{shortDescription && <span>{shortDescription}</span>}{installed && <span>{status}{installed.version ? ` · ${installed.version}` : ""}</span>}</div></div>
            {installed ? <button type="button" className="plugin-primary-button plugin-detail-try" disabled={busy || installed.feature_disabled || Boolean((installed.policy_managed || installed.user_config_writable === false) && !installed.enabled)} onClick={() => installed.enabled ? tryPlugin(installed, name) : void setPluginEnabled(installed, true)}>{installed.enabled ? t("立即试用") : t("启用插件")}</button>
              : entry && detail.source && <button ref={installButtonRef} type="button" className="plugin-primary-button plugin-detail-try" disabled={busy || Boolean(entry.load_error) || entry.installation?.available === false}
                title={entry.installation?.reason || entry.load_error} onClick={() => setInstallModalTarget({ plugin: entry, source: detail.source! })}>{savingName === entry.id ? <LoaderCircle size={16} className="settings-spin" /> : <Plus size={16} />}{savingName === entry.id ? t("安装中…") : t("安装插件")}</button>}</div>
          {starterPrompts.length ? <div className="plugin-starter-prompts" aria-label={t("插件起始提示")}>
            <div className="plugin-starter-prompt-list">
            {starterPrompts.map(prompt => <button key={prompt} type="button" aria-label={prompt} disabled={busy || (installed ? !installed.enabled : Boolean(entry?.load_error) || entry?.installation?.available === false)}
              onClick={() => installed ? tryPlugin(installed, name, prompt) : void installPlugin(entry!, detail.source!.name, prompt)}><span className="plugin-starter-prompt-text"><span className="plugin-starter-prompt-identity">{installed ? pluginLogo(installed, 18) : entry ? catalogLogo(entry, 18) : null}<strong>{name}</strong></span>{" "}{prompt}</span><span className="plugin-starter-arrow" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 20 20" fill="none"><path d="M8.8011 3.611C9.05912 3.44087 9.40989 3.46898 9.63703 3.69596C9.89673 3.95566 9.89673 4.37767 9.63703 4.63737L4.93977 9.33463H16.6663L16.8011 9.34831C17.1038 9.41043 17.3312 9.67859 17.3314 9.99967C17.3314 10.3209 17.1039 10.5888 16.8011 10.651L16.6663 10.6647H4.93879L9.63703 15.363L9.722 15.4674C9.89241 15.7255 9.86413 16.0761 9.63703 16.3034C9.40981 16.5306 9.05921 16.5587 8.8011 16.3883L8.69661 16.3034L2.86262 10.4704C2.60319 10.2108 2.6033 9.78962 2.86262 9.52995L8.69661 3.69596L8.8011 3.611Z" fill="currentColor" /></svg></span></button>)}
            </div>
          </div> : null}
          {longDescription && longDescription !== shortDescription && <p className="plugin-detail-description">{longDescription}</p>}

          {(failures.length > 0 || runtimeWarnings.length > 0) && <div className="plugin-detail-issues" role="status"><strong>{t("需要处理")}</strong>
            {failures.map((failure) => <p key={failure}>{failure === "dependency-unsatisfied" ? t("插件依赖尚未满足：{deps}", { deps: installed?.dependencies?.join("、") || t("查看插件清单中的依赖") }) : failure}</p>)}
            {runtimeWarnings.map((warning) => <p key={warning}>{warning}</p>)}
            <button type="button" className="skills-text-button" onClick={() => { void refresh({ showToast: true }); void reloadSkills(); }} disabled={busy}>{t("刷新加载状态")}</button>
          </div>}
          <section className="plugin-detail-components" aria-label={t("插件组件")}>
            {installed ? <>
              {Boolean(installed.mcp_server_count) && <div><span>{t("MCP 服务器 · {count}", { count: installed.mcp_server_count ?? 0 })}</span><button type="button" className="skills-text-button" onClick={() => openConfiguration("connectors")}>{t("配置 MCP 服务")}</button></div>}
              {componentMcp.map((server) => <p className="plugin-component-status" key={server.name}>{componentName(server)} · {mcpStatus(server)}{server.lastError ? ` · ${server.lastError}` : ""}</p>)}
              {missingMcp.map((name) => <p className="plugin-component-status" key={name}>{name} · {installed.enabled ? t("状态未知（待同步）") : t("已停用")}</p>)}
              {(componentSkills.length > 0 || skillsLoading || skillsError) && <section className="plugin-detail-skills" aria-label={t("技能")}><h3>{t("技能")}{!skillsLoading && ` · ${componentSkills.length}`}</h3>
                {skillsLoading && <p aria-live="polite">{t("正在读取技能…")}</p>}
                {skillsError && <p role="alert">{skillsError}</p>}
                {componentSkills.map(skill => <div className="plugin-detail-skill" key={skill.path}>
                  <BrandIcon value={skill.display_name || skill.name} inferBrand={false} fallback="skill" size={24} iconUrl={skill.icon_large || skill.icon} />
                  <button type="button" className="plugin-detail-skill-copy" onClick={() => setSkillDetailPath(skill.path)} aria-label={`${t("查看技能详情")} ${skill.name}`}><strong>{skill.display_name || skill.name}</strong><span>{skill.short_description || skill.description}</span></button>
                  {installed.enabled && <button type="button" className="settings-toggle" role="switch" aria-checked={skill.enabled} data-active={skill.enabled} disabled={skillsLoading || Boolean(pendingSkillPath)}
                    aria-label={`${skill.enabled ? t("停用") : t("启用")} ${skill.display_name || skill.name}`} onClick={() => void toggleSkill(skill)}><span /></button>}
                </div>)}
              </section>}
              {Boolean(installed.app_count) && <div><span>App · {installed.app_count}{installed.runtime_support?.apps === false ? t("（仅清单，当前未执行）") : ""}</span></div>}
              {Boolean(installed.hook_count) && <div><span>Hook · {installed.hook_count}{installed.runtime_support?.hooks === false ? t("（当前未执行）") : ""}</span></div>}
            </> : <>
              {entry?.mcp_server_names?.length ? <section className="plugin-detail-skills"><h3>{t("MCP 服务器 · {count}", { count: entry.mcp_server_names.length })}</h3>{entry.mcp_server_names.map(name => <p key={name}>{name}</p>)}</section> : entry?.mcpServers && <div><span>{t("MCP 服务器")}</span></div>}
              {entry?.skill_summaries?.length ? <section className="plugin-detail-skills"><h3>{t("技能")} · {entry.skill_summaries.length}</h3>{entry.skill_summaries.map(skill => {
                const skillDisabled = Boolean(entry.load_error) || entry.installation?.available === false;
                return <div className="plugin-detail-skill" key={skill.name}>
                  <BrandIcon value={skill.displayName || skill.name} inferBrand={false} fallback="skill" size={24} />
                  <button type="button" className="plugin-detail-skill-copy" disabled={skillDisabled}
                    aria-label={`${t("查看技能详情")} ${skill.name}`}
                    onClick={() => detail.source && setCatalogSkillDetail({ entry, source: detail.source, skill })}>
                    <strong>{skill.displayName || skill.name}</strong>
                    <span>{skill.description}</span>
                  </button>
                </div>;
              })}</section> : entry?.skills && <div><span>{t("技能")}</span></div>}
              {entry?.apps && Object.keys(entry.apps).length > 0 && <div><span>App</span></div>}
              {entry?.hooks && Object.keys(entry.hooks).length > 0 && <div><span>Hook</span></div>}
            </>}
          </section>
          {hasInformation && <section className="plugin-detail-registration" aria-label={t("插件信息")}><h3>{t("插件信息")}</h3><dl className="plugin-detail-meta">
            {Boolean(capabilities?.length) && <div><dt>{t("插件能力")}</dt><dd>{capabilities!.join(", ")}</dd></div>}
            {developer && <div><dt>{t("插件开发者")}</dt><dd>{developer}</dd></div>}
            {category && <div><dt>{t("插件分类")}</dt><dd>{category}</dd></div>}
            {version && <div><dt>{t("插件版本")}</dt><dd>{version}</dd></div>}
            {informationLinks.filter(link => link.url || link.required).map(link => <div key={link.label}><dt>{link.label}</dt><dd>{link.url
              ? <a href={link.url} onClick={event => { event.preventDefault(); void openPreferredWebLink(link.url!); }}>{link.url}</a>
              : t("插件信息不可用")}</dd></div>)}
          </dl></section>}
          {(declaredMcp.length > 0 || Boolean(installed?.mcp_server_count) || Boolean(entry?.mcp_server_names?.length) || Boolean(entry?.mcpServers)) && (
            <section className="plugin-detail-registration" data-testid="plugin-detail-settings" aria-label={isEn ? "Plugin MCP Settings" : "插件 MCP 扩展设置"}>
              <h3>{isEn ? "Settings" : "扩展设置"}</h3>
              <p style={{ margin: "0 0 8px", fontSize: 12.5, color: "var(--text-muted)" }}>
                {isEn
                  ? "Configure authentication, environment variables, and tool enablement for MCP servers bundled with this plugin."
                  : "配置此插件附带 MCP 服务器的授权凭据、环境变量与工具开关。"}
              </p>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="settings-action-button"
                  data-testid="plugin-detail-open-mcp-settings"
                  onClick={() => openConfiguration("connectors")}
                >
                  {isEn ? "Open MCP settings" : "打开 MCP 设置"}
                </button>
                {installed && (
                  <button
                    type="button"
                    className="settings-action-button"
                    data-testid="plugin-detail-app-tools"
                    onClick={() => setToolsDialogPlugin(installed)}
                  >
                    <Wrench size={14} aria-hidden="true" /> {isEn ? "Inspect tools & config" : "检查工具与 config.toml"}
                  </button>
                )}
              </div>
            </section>
          )}
          {installed && !(declaredMcp.length > 0 || Boolean(installed.mcp_server_count)) && Boolean(installed.app_count) && (
            <section className="plugin-detail-registration" data-testid="plugin-detail-settings" aria-label={isEn ? "App Tools" : "应用工具"}>
              <button
                type="button"
                className="settings-action-button"
                data-testid="plugin-detail-app-tools"
                onClick={() => setToolsDialogPlugin(installed)}
              >
                <Wrench size={14} aria-hidden="true" /> {isEn ? "Inspect App Tools & config.toml" : "检查应用工具与 config.toml"}
              </button>
            </section>
          )}
          {entry?.installation?.available === false && !installed && <p className="plugin-section-description" role="status">{entry.installation.reason}</p>}
          <div className="plugin-detail-actions">
            {installed && <button type="button" className="skills-text-button" data-testid="plugin-detail-edit" disabled={busy} onClick={() => openPluginEditor({ pluginId: installed.id || installed.name, pluginPath: installed.path, pluginName: name, mode: "edit" })}>{locale === "en-US" ? "Edit plugin" : "编辑插件"}</button>}
            {installed && installed.marketplace && <button type="button" className="skills-text-button" data-testid="plugin-detail-upgrade" disabled={busy} onClick={() => void upgradeInstalledPlugin(installed)}>{isEn ? "Upgrade plugin" : "更新插件"}</button>}
            {installed && <button type="button" className="skills-text-button" data-testid="plugin-detail-export-zip" disabled={busy} onClick={() => void packagePluginArchive(installed)}><Download size={14} aria-hidden="true" /> {isEn ? "Export ZIP" : "导出 ZIP"}</button>}
            {installed?.enabled && !installed.policy_managed && installed.user_config_writable !== false ? <button type="button" className="skills-text-button" disabled={busy} onClick={() => void setPluginEnabled(installed, false)}>{t("停用插件")}</button> : null}
            {installed?.managed && !installed.policy_managed && <button type="button" className="skills-text-button" disabled={busy} onClick={() => void confirmAndRemovePlugin(installed)}>{t("卸载插件")}</button>}
          </div>
          {installed && <details className="plugin-detail-location"><summary>{t("本地文件")}</summary><code>{installed.path}</code>{installed.manifest_path && <code>{installed.manifest_path}</code>}</details>}
          {skillDetailPath && (() => {
            const selected = componentSkills.find(skill => skill.path === skillDetailPath);
            return active && selected && <InstalledSkillDetailsDialog skill={selected} workspaceRoot={workingDirectory} pending={skillsLoading || Boolean(pendingSkillPath)}
              readOnly={!installed?.enabled} onToggle={() => void toggleSkill(selected)} onClose={() => setSkillDetailPath(null)} />;
          })()}
          {!installed && active && catalogSkillDetail && <InstalledSkillDetailsDialog
            skill={{
              name: catalogSkillDetail.skill.name,
              display_name: catalogSkillDetail.skill.displayName || catalogSkillDetail.skill.name,
              description: catalogSkillDetail.skill.description || "",
              source_level: "plugin",
              path: `catalog://${catalogSkillDetail.source.name}/${catalogSkillDetail.entry.name}/${catalogSkillDetail.skill.name}`,
              enabled: false,
            }}
            workspaceRoot={workingDirectory}
            pending={busy}
            readOnly
            presentation="catalog"
            catalogPluginSkill={{
              marketplace: catalogSkillDetail.source.name,
              pluginName: catalogSkillDetail.entry.name,
              skillName: catalogSkillDetail.skill.name,
              iconUrl: catalogSkillDetail.entry.iconUrl,
              iconAsset: catalogSkillDetail.entry.iconAsset,
              installed: installedPluginIds.has(catalogSkillDetail.entry.id),
              installDisabled: Boolean(catalogSkillDetail.entry.load_error) || catalogSkillDetail.entry.installation?.available === false,
              onInstall: () => void installPlugin(catalogSkillDetail.entry, catalogSkillDetail.source.name),
            }}
            onToggle={() => {}}
            onClose={() => setCatalogSkillDetail(null)}
          />}
        </section>;
      })()}
      <div className="plugin-list-page" hidden={Boolean(detail) || Boolean(catalog && active && requestedPluginId && !loading && marketplacesLoaded && !marketplacesLoading)}>
      {!catalog && !managedToolbar && (!toolbarHost || active) && !detail && (() => {
        const toolbar = <PluginSettingsToolbar busy={busy} onCreatePlugin={() => startCreatePluginConversation(workingDirectory, locale)} onImportPlugin={() => void importPluginArchive("folder")} onImportPluginArchive={() => void importPluginArchive("archive")} onAddMarketplace={() => setMarketplaceDialogOpen(true)} onAddMcpServer={() => openSettings("connectors")} />;
        return toolbarHost ? createPortal(toolbar, toolbarHost) : toolbar;
      })()}
      {catalog && <>
        {categoryTitle && <nav className="plugin-category-navigation" aria-label={t("插件位置")}>
          <button type="button" className="plugin-detail-back" aria-label={t("返回插件列表")} onClick={returnToDirectory}>{t("插件")}<ChevronRight size={14} /></button><span>{categoryTitle}</span>
        </nav>}
        <div ref={catalogHeaderRef} className="plugin-catalog-header-shell" data-scrolled={catalogHeaderScrolled || undefined}>
        <header className="plugin-catalog-page-header">
          <h1>{categoryTitle || t("插件")}</h1>
          <div className="plugin-catalog-toolbar">
            <div className="skills-search"><Search aria-hidden="true" /><input ref={catalogSearchInput} type="text" autoComplete="off" value={query} onChange={(event) => {
              setQuery(event.target.value);
              if (directory === "personal" && event.target.value.length > 0) useAppStore.setState({ skillsMarketplaceSelectedCategoryId: null });
            }} placeholder={formatMessage({ id: "skills.appsPage.search.plugins" })} aria-label={formatMessage({ id: "skills.appsPage.search.plugins" })} />
              {query.length > 0 && <button type="button" className="plugin-search-clear" aria-label={t("清除搜索")} onClick={() => { catalogSearchInput.current?.focus(); setQuery(""); }}><X size={16} /></button>}
            </div>
            <div className="plugin-catalog-actions">
              <button type="button" className="skills-icon-button" disabled={busy || marketplacesLoading} onClick={() => { void refresh({ showToast: true }); void loadMarketplaces(); }} aria-label={t("刷新插件")} title={t("刷新插件")}><RefreshCw className={loading || marketplacesLoading ? "settings-spin" : undefined} /></button>
              <button type="button" className="skills-icon-button" onClick={() => openSettings("plugins")} aria-label={t("插件设置")} title={t("插件设置")}><Settings /></button>
              <button type="button" className="skills-create-button" disabled={busy} aria-haspopup="menu" aria-expanded={Boolean(addMenu)} onClick={(event) => setAddMenu(addMenu ? null : event.currentTarget)}>{t("添加")}<ChevronDown /></button>
            </div>
          </div>
        </header>
        </div>
        {!categoryTitle && <div className="plugin-catalog-subtitle"><p>{t("连接插件，让 MiniCode 在你的各类工具中协同工作")}</p></div>}
        {!q && selectedCategoryId === null && <div className="plugin-directory-tabs" role="tablist" aria-label={formatMessage({ id: "skills.appsPage.directoryTabs.ariaLabel" })} onWheel={event => {
          const delta = event.deltaX || event.deltaY;
          if (delta !== 0) event.currentTarget.scrollLeft += delta;
        }} onKeyDown={event => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
          const current = tabs.findIndex(button => button === event.target);
          if (current < 0 || tabs.length === 0) return;
          event.preventDefault(); event.stopPropagation();
          const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
          const index = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
            : (current + (event.key === (rtl ? "ArrowLeft" : "ArrowRight") ? 1 : -1) + tabs.length) % tabs.length;
          tabs[index].focus();
          tabs[index].scrollIntoView({ block: "nearest", inline: "nearest" });
          selectDirectory(directoryTabs[index]);
        }}>
          {directoryTabs.map(value => {
            const label = value === "public" ? formatMessage({ id: "skills.appsPage.directoryTabs.public" })
              : value === "workspace" ? workspaceTabLabel
              : value === "teams" ? (isEn ? "Teams" : "团队")
              : formatMessage({ id: "skills.appsPage.directoryTabs.personal" });
            return <button type="button" key={value} role="tab" data-directory={value} id={`plugin-directory-${value}`} aria-controls="plugin-directory-results"
              aria-selected={directory === value} tabIndex={directory === value ? 0 : -1} onClick={() => selectDirectory(value)}>{label}</button>;
          })}
        </div>}
      </>}
      {!catalog && <section className="settings-group plugin-settings-group">
        {loadError && (
          <div className="plugin-load-error" role="alert">
            <div>
              <strong>{t("插件设置加载失败。")}</strong>
              {plugins.length > 0 && <span>{formatMessage({ id: "skills.appsPage.plugins.refreshError.message" })}</span>}
              <code>{loadError}</code>
            </div>
            <button type="button" onClick={() => void refresh({ showToast: true })} disabled={busy}>{formatMessage({ id: "skills.appsPage.plugins.refreshError.retry" })}</button>
          </div>
        )}

        <div className="plugin-local-list">
          {filteredPlugins.map((plugin) => {
            const pluginKey = plugin.id || plugin.name;
            const saving = savingName === pluginKey;
            const displayName = plugin.displayName || plugin.name;
            const description = plugin.shortDescription || plugin.description || t("本地 MiniCode 插件");
            return (
              <article
                key={`${pluginKey}:${plugin.path}`}
                className="plugin-local-row"
                data-enabled={plugin.enabled}
                aria-busy={saving}
              >
                <span className="plugin-local-icon">
                  {pluginLogo(plugin, 28)}
                </span>
                <div className="plugin-local-copy">
                  <div className="plugin-local-title">
                    <button type="button" className="plugin-detail-link" aria-label={t("查看插件详情 {pluginName}", { pluginName: pluginKey })} onClick={() => openDetail({ id: pluginKey, installed: plugin })}>{displayName}</button>
                    {plugin.policy_managed && (
                      <span className="plugin-policy-lock" title={t("此插件状态由组织策略管理")} aria-label={t("组织策略锁定")}>
                        <LockKeyhole aria-hidden="true" />
                      </span>
                    )}
                  </div>
                  <p title={plugin.longDescription || description}>{description}</p>
                  {(plugin.load_errors?.length ?? 0) > 0 && <p className="plugin-runtime-error" role="status">{pluginErrorText(plugin)}</p>}
                </div>
                <label className="plugin-switch">
                  <input
                    type="checkbox"
                    role="switch"
                    aria-checked={plugin.enabled}
                    aria-label={t(plugin.enabled ? "停用插件 {pluginName}" : "启用插件 {pluginName}", { pluginName: pluginKey })}
                    title={plugin.user_config_writable === false ? t("此插件由当前工作区配置控制") : undefined}
                    checked={plugin.enabled}
                    disabled={busy || plugin.policy_managed || plugin.user_config_writable === false || plugin.feature_disabled}
                    onChange={(event) => void setPluginEnabled(plugin, event.currentTarget.checked)}
                  />
                  <span><i /></span>
                </label>
                <ChevronRight className="plugin-row-chevron" size={14} aria-hidden="true" />
              </article>
            );
          })}
          {loading && plugins.length === 0 && <div className="plugin-empty">{t("正在加载插件…")}</div>}
          {!loading && plugins.length === 0 && !loadError && (
            <div className="plugin-empty">
              <span className="plugin-empty-icon"><Blocks aria-hidden="true" /></span>
              <strong>{t("还没有本地插件")}</strong>
              <p>{t("从插件市场浏览并安装插件。")}</p>
            </div>
          )}
          {!loading && plugins.length > 0 && filteredPlugins.length === 0 && !loadError && (
            <div className="plugin-empty" role="status">
              <strong>{t("没有找到插件")}</strong>
            </div>
          )}
        </div>
      </section>}
      {!catalog && marketplaceError && <div className="plugin-load-error" role="alert" aria-label={t("插件来源加载失败")}><span>{marketplaceError}</span><button type="button" onClick={() => void loadMarketplaces()}>{t("重试来源")}</button></div>}

      {catalog && <div className="plugin-catalog-body"><section className="plugin-marketplace-catalog" id="plugin-directory-results"
        role={q || selectedCategoryId !== null ? "region" : "tabpanel"} aria-labelledby={!q && selectedCategoryId === null ? `plugin-directory-${directory}` : undefined}
        aria-label={q || selectedCategoryId !== null ? categoryTitle || formatMessage({ id: "skills.appsPage.directoryTabs.ariaLabel" }) : undefined}>
        {loadError && <div className="plugin-load-error" role="alert"><div><strong>{t("插件设置加载失败。")}</strong>{plugins.length > 0 && <span>{formatMessage({ id: "skills.appsPage.plugins.refreshError.message" })}</span>}<code>{loadError}</code></div><button type="button" onClick={() => void refresh({ showToast: true })} disabled={busy}>{formatMessage({ id: "skills.appsPage.plugins.refreshError.retry" })}</button></div>}
        {marketplaceError && <div className="plugin-load-error" role="alert" aria-label={t("插件来源加载失败")}><span>{marketplaceError}</span><button type="button" onClick={() => void loadMarketplaces()}>{t("重试来源")}</button></div>}
        {directorySources.filter(source => source.error).map(source => {
          const isGitSource = ["git", "github"].includes(source.source?.source || "");
          return <div className="plugin-load-error" role="alert" key={source.name}>
            <span>{marketplaceName(source)}：{source.error}</span>
            <button type="button" disabled={busy} onClick={() => void (isGitSource ? upgradeMarketplace(source.name) : loadMarketplaces())}>
              {isGitSource ? t("重试") : (isEn ? "Reload" : "重新加载")}
            </button>
          </div>;
        })}
        {marketplacesLoading && marketplaces.length === 0 && <PluginCatalogSkeleton label={t("正在加载插件…")} />}
        {q || selectedCategoryId !== null ? <div className="plugin-discover-grid">{catalogItems.map(renderCatalogPlugin)}</div> : catalogSections.map(section => {
          const remaining = section.items.slice(6);
          const previewPlugins = remaining.filter(({ plugin }) => plugin.iconAsset || plugin.iconDarkAsset || plugin.iconUrl || plugin.iconDarkUrl || (plugin.path && (plugin.iconVariant || plugin.iconVariants?.length))).slice(0, 3);
          return <section className="plugin-source-catalog" key={section.id} aria-label={section.title}>
            <div className="plugin-catalog-heading"><h3>{directory === "public"
              ? <button type="button" onClick={() => useAppStore.setState({ skillsMarketplaceSelectedCategoryId: section.id })}>{section.title}<ChevronRight size={16} /></button>
              : section.title}</h3></div>
            <div className="plugin-discover-grid">{section.items.slice(0, 6).map(renderCatalogPlugin)}</div>
            {directory === "personal" && remaining.length > 0 && <button type="button" className="plugin-category-more" onClick={() => useAppStore.setState({ skillsMarketplaceSelectedCategoryId: section.id })}>
              {previewPlugins.length > 0 && <span className="plugin-category-preview" aria-hidden="true">{previewPlugins.map(({ plugin, source }) => <span key={`${source.name}:${plugin.id}`}>{catalogLogo(plugin, 24)}</span>)}</span>}
              <span>{t("查看 {pluginNames} 等更多插件", { pluginNames: remaining.slice(0, 2).map(({ plugin }) => plugin.interface?.displayName || plugin.name).join(", ") })}</span>
            </button>}
          </section>;
        })}
        {marketplacesLoaded && !marketplacesLoading && !marketplaceError && !directorySources.some(source => source.error) && catalogItems.length === 0 && <div className="plugin-empty" role="status"><strong>{t("没有找到插件")}</strong>
          {directory === "personal" && directorySources.length === 0 && <p>{t("添加 GitHub 仓库、Git 地址或本地插件市场。")}</p>}
        </div>}
      </section></div>}

      {active && addMenu && <ContextMenu position={{ x: 0, y: 0 }} anchor={addMenu} className="plugin-add-menu" itemFontSize="var(--text-chrome)" ariaLabel={t("添加插件")} onClose={() => setAddMenu(null)} items={[
        { label: t("创建插件"), icon: <Plugin />, onClick: () => startCreatePluginConversation(workingDirectory, locale) },
        { label: isEn ? "Import plugin folder" : "导入插件文件夹", icon: <Folder size={15} />, onClick: () => void importPluginArchive("folder") },
        { label: isEn ? "Import plugin .zip archive" : "导入插件 .zip 压缩包", icon: <Upload size={15} />, onClick: () => void importPluginArchive("archive") },
        { label: t("添加插件市场"), icon: <Plus />, onClick: () => setMarketplaceDialogOpen(true) },
        { label: t("添加 MCP 服务器"), icon: <McpSourceIcon />, onClick: () => { useAppStore.setState({ skillsMarketplaceOpen: false }); openSettings("connectors"); } },
      ]} />}
      {active && cardMenu && <ContextMenu position={{ x: 0, y: 0 }} anchor={cardMenu.anchor} className="plugin-add-menu" itemFontSize="var(--text-chrome)" ariaLabel={isEn ? "Plugin actions" : "插件操作"} onClose={() => setCardMenu(null)} items={[
        {
          label: cardMenu.plugin.enabled ? t("停用插件") : t("启用插件"),
          disabled: busy || cardMenu.plugin.policy_managed || cardMenu.plugin.user_config_writable === false || cardMenu.plugin.feature_disabled,
          onClick: () => void setPluginEnabled(cardMenu.plugin, !cardMenu.plugin.enabled),
        },
        ...(cardMenu.plugin.marketplace ? [{
          label: isEn ? "Upgrade plugin" : "更新插件",
          icon: <RefreshCw size={14} />,
          disabled: busy,
          onClick: () => void upgradeInstalledPlugin(cardMenu.plugin),
        }] : []),
        {
          label: isEn ? "Export ZIP" : "导出 ZIP",
          icon: <Download size={14} />,
          disabled: busy,
          onClick: () => void packagePluginArchive(cardMenu.plugin),
        },
        ...(cardMenu.plugin.managed && !cardMenu.plugin.policy_managed ? [{
          label: t("卸载插件"),
          icon: <Trash2 size={14} />,
          danger: true,
          disabled: busy,
          onClick: () => void confirmAndRemovePlugin(cardMenu.plugin),
        }] : []),
      ]} />}
      </div>
      </>}
      {removingMarketplace && <MarketplaceRemoveDialog active={active} marketplace={removingMarketplace.source} onLoadInstalled={loadMarketplacePlugins}
        onUninstall={uninstallMarketplacePlugin} onRefreshRuntime={refreshMarketplaceRuntime}
        onRemove={() => removeMarketplace(removingMarketplace.source)} onClose={() => setRemovingMarketplace(undefined)} />}
      {marketplaceDialogOpen && <PluginMarketplaceDialog active={active || (managedToolbar && loadInventory)} onAdd={addMarketplace} onClose={() => { setMarketplaceDialogOpen(false); onMarketplaceDialogClose?.(); }} />}
      {installModalTarget && (
        <Suspense fallback={null}>
          <PluginInstallModal
            mode="install"
            plugin={installModalTarget.plugin}
            source={installModalTarget.source}
            workspaceRoot={workingDirectory}
            installing={activeOperation === "install"}
            onConfirmInstall={async () => installPlugin(installModalTarget.plugin, installModalTarget.source.name, installModalTarget.prompt)}
            onOpenConnectors={() => {
              useAppStore.setState({ skillsMarketplaceOpen: false });
              openSettings("connectors");
            }}
            onClose={() => setInstallModalTarget(null)}
          />
        </Suspense>
      )}
      {toolsDialogPlugin && (
        <Suspense fallback={null}>
          <PluginInstallModal
            mode="tools"
            plugin={toolsDialogPlugin}
            workspaceRoot={workingDirectory}
            onOpenConnectors={() => {
              useAppStore.setState({ skillsMarketplaceOpen: false });
              openSettings("connectors");
            }}
            onClose={() => setToolsDialogPlugin(null)}
          />
        </Suspense>
      )}
    </div>
  );
};
