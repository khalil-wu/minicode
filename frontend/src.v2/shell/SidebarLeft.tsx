import { useI18n } from "../i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { AppearanceDisclosureDown } from "../lib/appearance-disclosure-source-icons";
import { ActivityFilter, ActivityFilterBadge, BellBadge } from "../lib/codex-source-icons";
import { Bell, CalendarCheck, Plugin, Search, X } from "../lib/icons";
import { CustomizePluginsIcon, CustomizeSkillsIcon } from "../lib/customize-source-icons";
import { useAppStore } from "../stores";
import { readLS, writeLS } from "../stores/shared-helpers";
import { setCodeMainChatVisible } from "./code-main-chat";
import { LeftSidebarResizeHandle, useLeftSidebarResize } from "./useLeftSidebarResize";
import { ConfirmDialog, type ConfirmDialogState } from "./sidebarComponents";
import { ConversationsTab } from "./ConversationsTab";
import { SourceNavigationButton } from "../components/SourceNavigationButton";
import { SidebarModeMenu, useSidebarModeMenu } from "./SidebarModeMenu";
import { closeAutomations } from "../lib/automations-navigation";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { useComposerPlugins } from "../composer/useComposerPlugins";
import { BrandIcon } from "../components/BrandIcon";
import { pluginAssetResourceUrlWithToken } from "../protocol/api";
import { currentNewConversationOptions } from "../lib/new-conversation";
import { visitNavigationRoot } from "../lib/page-navigation";
import { SidebarMarqueeText } from "./SidebarMarqueeText";
import { SidebarNewChatIcon } from "./SidebarNewChatIcon";
import { HeaderShortcutTip } from "./HeaderShortcutTip";
import { SidebarSearchIcon } from "./SidebarSearchIcon";
import { AccountRailAvatar, ProfileAccountMenu } from "./AccountMenu";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import "./ShellMenus.css";

const ACTIVITY_VIEW_KEY = "minicode.sidebar.activityView";

export function selectWorkbenchAppMode(mode: "cowork" | "code"): void {
  closeAutomations();
  useAppStore.setState({
    modelsOpen: false,
    skillsMarketplaceOpen: false,
    skillsMarketplaceReturnTarget: "app",
    skillsMarketplaceReturnSettingsTab: null,
    projectsOpen: false,
  });
  const state = useAppStore.getState();
  const wasCode = state.appMode === "code";
  state.setAppMode(mode);
  if (mode === "code") {
    if (!wasCode && useAppStore.getState().rightPanelOpen) {
      useAppStore.setState({ rightPanelOpen: false, rightPanelExpanded: false });
    }
    const nextState = useAppStore.getState();
    if (!wasCode && nextState.workbenchLayout === "tabs") {
      setCodeMainChatVisible(true, { preserveFocus: true });
    }
    if (!wasCode || !nextState.panelSlots.some((slot) => slot.maximized)) {
      const editor = useAppStore.getState().panelSlots.find((slot) => slot.kind === "editor");
      if (editor) useAppStore.getState().focusPanel(editor.id);
    }
  }
}

export const SidebarLeft = ({
  embedded = false,
  withGlobalRail = false,
  onNavigate,
}: {
  embedded?: boolean;
  withGlobalRail?: boolean;
  onNavigate?: () => void;
}) => {
  const { t: tr, formatMessage } = useI18n();
  const appMode = useAppStore((s) => s.appMode);
  const conversationId = useAppStore((s) => s.conversationId);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const newChatActive = useAppStore(state => !state.conversationId && !state.pendingConversationSwitchId
    && (withGlobalRail || !state.workingDirectory) && !state.skillsMarketplaceOpen
    && (!state.activeConversationDraftId || state.conversationDrafts[state.activeConversationDraftId]?.sidebarSectionId == null));
  const startConversationDraft = useAppStore((s) => s.startConversationDraft);
  const toggleCommandPalette = useAppStore((s) => s.toggleCommandPalette);
  const skillsMarketplaceOpen = useAppStore((s) => s.skillsMarketplaceOpen);
  const toggleSettings = useAppStore((s) => s.toggleSettings);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);
  const globalSearchEnabled = capabilityFeatureEnabled(runtimeCapabilities, "global_search", true);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState>(null);
  const [profileMenu, setProfileMenu] = useState<{ x: number; y: number } | null>(null);
  const [catalogQuery, setCatalogQuery] = useState<string | null>(null);
  const catalogSearchTrigger = useRef<HTMLButtonElement>(null);
  const catalogSearchInput = useRef<HTMLInputElement>(null);
  const profileTrigger = useRef<HTMLButtonElement>(null);
  const { menu: modeMenu, triggerProps: modeTriggerProps, close: closeModeMenu } = useSidebarModeMenu();
  const [activityView, setActivityView] = useState(() => readLS(ACTIVITY_VIEW_KEY) === "true");
  const toggleActivityView = useCallback(() => setActivityView(active => { writeLS(ACTIVITY_VIEW_KEY, String(!active)); return !active; }), []);
  useEffect(() => {
    const onToggleActivity = (event: Event) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      toggleActivityView();
    };
    window.addEventListener("sidebar:toggle-activity-view", onToggleActivity);
    return () => window.removeEventListener("sidebar:toggle-activity-view", onToggleActivity);
  }, [toggleActivityView]);
  const [needsAttention, setNeedsAttention] = useState(false);
  const shortcutBindings = useAppStore(state => state.shortcutBindings);
  const activityHint = activityView ? tr("关闭活动视图") : tr("查看活动");
  const activityLabel = !activityView && needsAttention ? tr("查看活动，有聊天需要关注") : activityHint;
  const modeTrigger = useRef<HTMLButtonElement>(null);
  const { sidebarRef, isOpen, contentTotalWidth, resizeHandleProps } = useLeftSidebarResize({ embedded, withGlobalRail });
  useEffect(() => {
    if (!isOpen || skillsMarketplaceOpen) closeModeMenu();
    if (!isOpen || withGlobalRail) setProfileMenu(null);
  }, [closeModeMenu, isOpen, skillsMarketplaceOpen, withGlobalRail]);
  useEffect(() => { if (!skillsMarketplaceOpen) setCatalogQuery(null); }, [skillsMarketplaceOpen]);
  useEffect(() => { sidebarRef.current!.inert = !isOpen; }, [isOpen]);

  const startSession = () => {
    const state = useAppStore.getState();
    leaveMarketplace();
    startConversationDraft(currentNewConversationOptions(state));
    onNavigate?.();
  };
  const navigate = (action: () => void) => {
    action();
    onNavigate?.();
  };
  const leaveMarketplace = useCallback(() => {
    closeAutomations();
    useAppStore.setState({ modelsOpen: false, skillsMarketplaceOpen: false, skillsMarketplaceReturnTarget: "app", skillsMarketplaceReturnSettingsTab: null, projectsOpen: false });
  }, []);
  const navigateToContent = useCallback(() => {
    leaveMarketplace();
    onNavigate?.();
  }, [leaveMarketplace, onNavigate]);

  const openAutomationsPanel = () => navigate(() => visitNavigationRoot("automations"));

  const navigationWidth = withGlobalRail ? `calc(${contentTotalWidth}px - var(--desktop-rail-width))` : `${contentTotalWidth}px`;
  const ActivityIcon = withGlobalRail
    ? !activityView && needsAttention ? ActivityFilterBadge : ActivityFilter
    : !activityView && needsAttention ? BellBadge : Bell;
  const sidebarWidth = embedded ? "100%" : isOpen ? navigationWidth : "0px";

  return (
    <aside
      ref={sidebarRef}
      className="mc-sidebar-left flex flex-col"
      data-sidebar-navigation-root={skillsMarketplaceOpen ? "catalog" : "threads"}
      data-sidebar-collapsed={isOpen ? undefined : ""}
      data-open={isOpen ? "true" : "false"}
      data-embedded={embedded ? "true" : "false"}
      aria-hidden={!isOpen}
      style={{
        position: "relative",
        display: "flex",
        flexDirection: "column",
        overflow: "visible",
        ...(isOpen ? { paddingInline: 0, paddingBottom: 0 } : { padding: 0 }),
        boxSizing: "border-box",
        width: sidebarWidth,
        minWidth: 0,
        background: "var(--native-sidebar-background, var(--desktop-shell-background))",
        opacity: isOpen ? 1 : 0,
      }}
    >
      <div className="mc-sidebar-left-inner" style={{ width: embedded ? "100%" : navigationWidth }}>
      <div className="mc-sidebar-heading">
      <span className="mc-sidebar-brand">{skillsMarketplaceOpen ? tr("sidebar.customize") : (
        <SourceNavigationButton ref={modeTrigger} className="mc-sidebar-mode-toggle" aria-label={tr("切换工作模式")} {...modeTriggerProps}>
          <span>{appMode === "code" ? "Code" : "MiniCode"}</span><AppearanceDisclosureDown size={14} />
        </SourceNavigationButton>
      )}</span>
      <div className="mc-sidebar-heading-actions">
        {!skillsMarketplaceOpen && <HeaderShortcutTip title={activityHint} bindings={shortcutBindings.togglePriorityFilter}>
          <SourceNavigationButton className="mc-sidebar-bell" aria-label={activityLabel} aria-pressed={activityView}
            selected={false} onClick={toggleActivityView}>
            <ActivityIcon size={16} />
          </SourceNavigationButton>
        </HeaderShortcutTip>}
        {skillsMarketplaceOpen ? <button ref={catalogSearchTrigger} type="button" className="btn-ghost mc-icon-button"
          aria-label={formatMessage({ id: "browserPluginSettings.searchInstalled" })} title={formatMessage({ id: "browserPluginSettings.searchInstalled" })} aria-expanded={catalogQuery !== null}
          aria-controls="customize-installed-search" aria-pressed={catalogQuery !== null}
          onClick={() => setCatalogQuery(query => query === null ? "" : null)}><Search size={16} /></button>
        : globalSearchEnabled && <HeaderShortcutTip title={tr("搜索")} bindings={shortcutBindings.commandPalette}>
          <SourceNavigationButton aria-label={tr("搜索")} aria-haspopup="dialog" onClick={() => navigate(toggleCommandPalette)}>
            <SidebarSearchIcon />
          </SourceNavigationButton>
        </HeaderShortcutTip>}
      </div>
      </div>

      {skillsMarketplaceOpen && catalogQuery !== null && <label className="mc-sidebar-catalog-search">
        <Search size={16} aria-hidden="true" />
        <input ref={catalogSearchInput} id="customize-installed-search" type="text" autoComplete="off" autoFocus value={catalogQuery} aria-label={formatMessage({ id: "browserPluginSettings.searchInstalled" })} placeholder={formatMessage({ id: "browserPluginSettings.searchInstalled" })}
          onChange={event => setCatalogQuery(event.target.value)} onKeyDown={event => {
            if (isImeComposingEvent(event)) {
              if (event.key === "Escape") event.stopPropagation();
              return;
            }
            if (event.defaultPrevented || event.key !== "Escape") return;
            event.preventDefault(); event.stopPropagation(); setCatalogQuery(null); catalogSearchTrigger.current?.focus();
          }} />
        {catalogQuery.length > 0 && <button type="button" className="mc-sidebar-catalog-search-clear" aria-label={tr("清除搜索")} onClick={() => { catalogSearchInput.current?.focus(); setCatalogQuery(""); }}><X size={16} aria-hidden="true" /></button>}
      </label>}

      <nav hidden={skillsMarketplaceOpen} className="mc-sidebar-nav" aria-label={tr("工作区导航")} style={skillsMarketplaceOpen ? { display: "none" } : { display: "grid" }}>
        <div className="mc-sidebar-primary-actions">
          <SidebarAction excludeFromNavigation active={newChatActive} icon={<SidebarNewChatIcon />} label={tr("新聊天")} onClick={startSession} />
        </div>
        {!withGlobalRail && <SidebarAction icon={<CalendarCheck />} label={tr("已安排")} onClick={openAutomationsPanel} />}
        {!withGlobalRail && <SidebarAction icon={<Plugin />} label={tr("插件")} active={skillsMarketplaceOpen} onClick={() => navigate(() => visitNavigationRoot("plugins"))} />}
      </nav>

      {skillsMarketplaceOpen && <CatalogSidebar key={workingDirectory} workspaceRoot={workingDirectory} searchQuery={catalogQuery ?? ""} onNavigate={onNavigate} />}
      <div hidden={skillsMarketplaceOpen} className="mc-sidebar-mode-content" data-mode={appMode} style={skillsMarketplaceOpen ? { display: "none" } : undefined}>
          <ConversationsTab
            conversationId={conversationId ?? ""}
            onNavigate={navigateToContent}
            onSetConfirmDialog={setConfirmDialog}
            showRecent
            activityView={activityView}
            onAttentionChange={setNeedsAttention}
          />
      </div>

      {!withGlobalRail && <div className="mc-sidebar-footer">
        <button ref={profileTrigger} type="button" className="mc-sidebar-profile-button" aria-label={tr("打开个人资料菜单")} aria-haspopup="menu" aria-expanded={Boolean(profileMenu)} onClick={event => {
          const bounds = event.currentTarget.getBoundingClientRect();
          setProfileMenu(profileMenu ? null : { x: bounds.left, y: bounds.top });
        }}><AccountRailAvatar size={18} /><span>MiniCode</span></button>
      </div>}
      {isOpen && !withGlobalRail && profileMenu && <ProfileAccountMenu
        position={profileMenu}
        anchor={profileTrigger.current!}
        returnFocusTo={profileTrigger.current!}
        side="top"
        align="start"
        style={{ width: Math.max(248, sidebarRef.current!.getBoundingClientRect().width - 16) }}
        onOpenSettings={() => navigate(() => { useAppStore.getState().setSettingsTab("general"); toggleSettings(); })}
        onClose={() => setProfileMenu(null)}
      />}
      </div>
      {isOpen && !skillsMarketplaceOpen && modeMenu && <SidebarModeMenu menu={modeMenu} mode={appMode === "code" ? "code" : "cowork"} onClose={closeModeMenu} onRestoreFocus={() => {
        const stillOpen = embedded || useAppStore.getState().leftSidebarWidth > 0;
        if (stillOpen) modeTrigger.current?.focus();
        else {
          const toggle = document.querySelector<HTMLButtonElement>(".mc-header-start button:not([aria-haspopup])")
            ?? document.querySelector<HTMLButtonElement>('.mc-header [data-testid="header-layout-primary-sidebar"]');
          toggle?.focus();
        }
      }} onSelect={mode => navigate(() => selectWorkbenchAppMode(mode))} />}
      {!embedded && <LeftSidebarResizeHandle {...resizeHandleProps} insetIndicator={withGlobalRail && !skillsMarketplaceOpen} />}

      {confirmDialog && (
        <ConfirmDialog
          dialog={confirmDialog}
          onCancel={() => setConfirmDialog(null)}
          onConfirm={() => {
            const action = confirmDialog.onConfirm;
            setConfirmDialog(null);
            action();
          }}
        />
      )}
    </aside>
  );
};

function CatalogSidebar({ workspaceRoot, searchQuery, onNavigate }: { workspaceRoot: string; searchQuery: string; onNavigate?: () => void }) {
  const { t: tr, locale } = useI18n();
  const tab = useAppStore(state => state.skillsMarketplaceTab);
  const selectedPluginId = useAppStore(state => state.skillsMarketplaceSelectedPluginId);
  const resolvedTheme = useAppStore(state => state.resolvedTheme);
  const { plugins, loading, error, refresh } = useComposerPlugins(true, workspaceRoot);
  const query = searchQuery.trim().toLocaleLowerCase();
  const visiblePlugins = useMemo(() => {
    const collator = new Intl.Collator(locale, { sensitivity: "base" });
    return plugins.filter(plugin => !query || [plugin.name, plugin.displayName].filter(Boolean).join(" ").toLocaleLowerCase().includes(query))
      .sort((a, b) => collator.compare(a.displayName || a.name, b.displayName || b.name));
  }, [plugins, query, locale]);
  return <div className="mc-sidebar-catalog">
    <nav aria-label={tr("自定义导航")}>
      <SidebarAction icon={<CustomizePluginsIcon />} label={tr("插件")} active={tab === "plugins" && selectedPluginId === null} onClick={() => { useAppStore.setState({ skillsMarketplaceTab: "plugins", skillsMarketplaceSelectedPluginId: null, skillsMarketplaceSelectedCategoryId: null }); onNavigate?.(); }} />
      <SidebarAction icon={<CustomizeSkillsIcon />} label={tr("技能")} active={tab === "skills"} onClick={() => { useAppStore.setState({ skillsMarketplaceTab: "skills", skillsMarketplaceSelectedPluginId: null, skillsMarketplaceSelectedCategoryId: null }); onNavigate?.(); }} />
    </nav>
    <section className="mc-sidebar-catalog-installed" aria-label={tr("已安装")}>
    <div className="mc-sidebar-catalog-heading">{tr("已安装")}</div>
    <div className="mc-sidebar-catalog-list">
      {loading && <div className="mc-sidebar-catalog-status" role="status">{tr("正在读取插件…")}</div>}
      {error && <div className="mc-sidebar-catalog-status" role="alert">{error}<button type="button" onClick={refresh}>{tr("重新读取")}</button></div>}
      {!loading && !error && !visiblePlugins.length && <div className="mc-sidebar-catalog-status">{query ? tr("没有匹配的插件") : tr("未安装任何插件")}</div>}
      {visiblePlugins.map(plugin => {
        const variant = resolvedTheme === "dark" && plugin.iconVariants?.includes("logo-dark") ? "logo-dark" : plugin.iconVariant;
        const iconUrl = variant ? pluginAssetResourceUrlWithToken(plugin.path, variant, undefined, workspaceRoot) : plugin.iconUrl;
        return <SidebarAction key={plugin.id} icon={<BrandIcon value={plugin.displayName || plugin.name} iconUrl={iconUrl} inferBrand={false} size={16} fallbackIcon={<Plugin size={16} />} />} label={plugin.displayName || plugin.name} active={tab === "plugins" && selectedPluginId === plugin.id} onClick={() => {
        useAppStore.setState({ skillsMarketplaceTab: "plugins", skillsMarketplaceSelectedPluginId: plugin.id }); onNavigate?.();
      }} />; })}
    </div>
    </section>
  </div>;
}

const SidebarAction = ({
  icon,
  label,
  active = false,
  excludeFromNavigation,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  active?: boolean;
  excludeFromNavigation?: boolean;
  onClick: () => void;
}) => (
  <button
    type="button"
    className="btn-ghost mc-sidebar-action"
    data-sidebar-cycle-item={excludeFromNavigation ? undefined : ""}
    aria-current={active ? "page" : undefined}
    data-active={active ? "true" : undefined}
    onClick={onClick}
  >
    <span className="mc-sidebar-action-icon" aria-hidden="true">{icon}</span>
    <SidebarMarqueeText>{label}</SidebarMarqueeText>
  </button>
);
