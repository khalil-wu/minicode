import { useI18n } from "../i18n";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode, Ref } from "react";
import { FloatingSidebarContext, useFloatingSidebar, useFloatingSidebarMotion } from "./floating-sidebar";
import { AppearanceDisclosureDown } from "../lib/appearance-disclosure-source-icons";
import { ActivityFilter, ActivityFilterBadge, Plugin } from "../lib/codex-source-icons";
import { Check, GitPullRequest, Layers, Pin, Search, Settings, X } from "../lib/icons";
import { closeCodeReview, openCodeReview, useCodeReviewRoute } from "../lib/code-review-navigation";
import { CustomizePluginsIcon, CustomizeSkillsIcon } from "../lib/customize-source-icons";
import { useAppStore } from "../stores";
import { readLS, writeLS } from "../stores/shared-helpers";
import { selectWorkbenchAppMode } from "./workbench-mode-switch";
import { LeftSidebarResizeHandle, useLeftSidebarResize } from "./useLeftSidebarResize";
import { ConfirmDialog, type ConfirmDialogState } from "./sidebar-components";
import { ConversationsTab } from "./ConversationsTab";
import { SourceNavigationButton } from "../components/SourceNavigationButton";
import { ContextMenu } from "../components/ContextMenu";
import { DesktopContextMenu } from "./SidebarNativeMenu";
import { SidebarModeMenu, useSidebarModeMenu } from "./SidebarModeMenu";
import { closeAutomations, markAllAutomationsRead, useAutomationsPageState, useAutomationsReadAt, useAutomationsUnreadCount } from "../lib/automations-navigation";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { useComposerPlugins } from "../composer/useComposerPlugins";
import { BrandIcon } from "../components/BrandIcon";
import { pluginAssetResourceUrlWithToken } from "../protocol/api";
import { currentNewConversationOptions } from "../lib/new-conversation";
import { selectedWorkspaceProject } from "../lib/project-registry";
import { visitNavigationRoot } from "../lib/page-navigation";
import { openSettings, publishSettingsDeepLink } from "../lib/settings-navigation";
import { useStandaloneRouteStore } from "../lib/standalone-routes";
import { desktop, runtime, type DesktopPetState } from "../desktop/runtime";
import { pushToast } from "../overlays/ToastContainer";
import { SettingsSourceIcon } from "../overlays/SettingsSourceIcon";
import { SidebarMarqueeText } from "./SidebarMarqueeText";
import { scheduledMarkReadIcon, SidebarPluginsIcon, SidebarProjectsIcon, SidebarScheduledIcon } from "./SidebarDestinationIcons";
import { SidebarNewChatIcon } from "./SidebarNewChatIcon";
import { SidebarMoreMenu, type SidebarMoreMenuItem } from "./SidebarMoreMenu";
import { SidebarCustomizationPanel } from "./SidebarCustomizationPanel";
import { orderedPinnedDestinations, orderedUnpinnedDestinations, reorderSidebarDestinations, resetSidebarCustomization, setSidebarDestinationPinned, useSidebarCustomization, type SidebarDestinationId } from "./sidebar-customization";
import { HeaderShortcutTip } from "./HeaderShortcutTip";
import { SidebarSearchIcon } from "./SidebarSearchIcon";
import { AccountRailAvatar, ProfileAccountMenu } from "./AccountMenu";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { returnFromMarketplace } from "./marketplace-return";
import "./ShellMenus.css";

const ACTIVITY_VIEW_KEY = "minicode.sidebar.activityView";

export const SidebarLeft = ({
  embedded = false,
  floatingHeaderRef,
  onNavigate,
}: {
  embedded?: boolean;
  floatingHeaderRef?: Ref<HTMLDivElement>;
  onNavigate?: () => void;
}) => {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const appMode = useAppStore((s) => s.appMode);
  const conversationId = useAppStore((s) => s.conversationId);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const skillsMarketplaceOpen = useAppStore((s) => s.skillsMarketplaceOpen);
  const projectsOpen = useAppStore((s) => s.projectsOpen);
  const { open: automationsOpen } = useAutomationsPageState();
  const explicitAutomationUnread = useAutomationsUnreadCount();
  const automationsReadAt = useAutomationsReadAt();
  const latestScheduledTaskRunMs = useAppStore((state) =>
    state.scheduledTasks.reduce((latest, task) => {
      const lastRunMs = task.last_run_at ? Date.parse(task.last_run_at) : 0;
      return Number.isFinite(lastRunMs) && lastRunMs > latest ? lastRunMs : latest;
    }, 0),
  );
  const hasScheduledTaskUnread = latestScheduledTaskRunMs > automationsReadAt;
  const hasUnreadAutomations = explicitAutomationUnread > 0 || hasScheduledTaskUnread;
  const pinnedMcpApps = useAppStore((state) => state.workbenchPreferences.pinnedMcpApps);
  const setWorkbenchPreferences = useAppStore((state) => state.setWorkbenchPreferences);
  const activeStandaloneRoute = useStandaloneRouteStore((state) => state.activeRoute);
  const { open: reviewOpen } = useCodeReviewRoute();
  const connected = useAppStore(state => state.isConnected);
  // 49173 946952 → uOpX.T. MiniCode serves review through the connected
  // workspace's GitHub/GitLab APIs, independently of the chat provider.
  const reviewAvailable = appMode === "cowork" && connected && runtime()?.remoteHost?.kind !== "wsl";
  // 49173 tj → JFmp.n: the work home belongs to an explicitly selected
  // project, while an unregistered directory can still use ordinary New chat.
  const recentWorkspaces = useAppStore((state) => state.recentWorkspaces);
  const activeProject = useMemo(() => appMode === "cowork" && workingDirectory
    ? selectedWorkspaceProject(recentWorkspaces, workingDirectory, workingDirectory)
    : undefined, [appMode, recentWorkspaces, workingDirectory]);
  const newChatActive = useAppStore((state) =>
    !reviewOpen && !activeProject && !state.conversationId && !state.pendingConversationSwitchId
    && !state.skillsMarketplaceOpen && !state.projectsOpen && !automationsOpen
    && (!state.activeConversationDraftId || state.conversationDrafts[state.activeConversationDraftId]?.sidebarSectionId == null),
  );
  const startConversationDraft = useAppStore((s) => s.startConversationDraft);
  const toggleCommandPalette = useAppStore((s) => s.toggleCommandPalette);
  const toggleSettings = useAppStore((s) => s.toggleSettings);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);
  const globalSearchEnabled = capabilityFeatureEnabled(runtimeCapabilities, "global_search", true);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState>(null);
  const [profileMenu, setProfileMenu] = useState<{ x: number; y: number } | null>(null);
  const [navigationMenu, setNavigationMenu] = useState<{
    x: number; y: number; anchor: HTMLButtonElement; label: string; scheduled: boolean; customize: boolean;
  } | null>(null);
  const [pinnedAppMenu, setPinnedAppMenu] = useState<{ x: number; y: number; server: string; toolName: string } | null>(null);
  const [projectActionsHost, setProjectActionsHost] = useState<HTMLSpanElement | null>(null);
  const [projectNavigationVisible, setProjectNavigationVisible] = useState(false);
  const customization = useSidebarCustomization();
  const [sidebarCustomizing, setSidebarCustomizing] = useState(false);
  const [customizePosition, setCustomizePosition] = useState<{ left: number; top: number; width: number } | null>(null);
  const customizeReturnFocus = useRef<HTMLElement | null>(null);
  const [catalogQuery, setCatalogQuery] = useState<string | null>(null);
  const catalogSearchTrigger = useRef<HTMLButtonElement>(null);
  const catalogSearchInput = useRef<HTMLInputElement>(null);
  const profileTrigger = useRef<HTMLButtonElement>(null);
  const pets = desktop()?.pets;
  const [petState, setPetState] = useState<DesktopPetState>();
  useEffect(() => {
    if (!pets) return;
    let current = true;
    let receivedState = false;
    const unsubscribe = pets.onStateChanged(state => { receivedState = true; if (current) setPetState(state); });
    void pets.getState().then(state => { if (current && !receivedState) setPetState(state); }).catch(error => { if (current) pushToast(String(error), "error"); });
    return () => { current = false; unsubscribe(); };
  }, [pets]);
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
  const settingsOpen = useAppStore(state => state.settingsOpen || state.modelsOpen);
  const reducedMotion = useAppStore(state => state.reducedMotion);
  const allowFloating = !embedded && !settingsOpen && appMode !== "code";
  const { sidebarRef, isOpen: pinned, contentTotalWidth, resizeHandleProps } = useLeftSidebarResize({ embedded, floating: allowFloating });
  const hover = useFloatingSidebar(allowFloating && !pinned, contentTotalWidth, resizeHandleProps.isResizing);
  const floating = useFloatingSidebarMotion(sidebarRef, hover.open, allowFloating && !pinned, reducedMotion);
  const isOpen = pinned || hover.open;
  useEffect(() => {
    if (!isOpen || skillsMarketplaceOpen) {
      closeModeMenu();
      setProfileMenu(null);
      setNavigationMenu(null);
      setPinnedAppMenu(null);
    }
  }, [closeModeMenu, isOpen, skillsMarketplaceOpen]);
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
    closeCodeReview();
    useAppStore.setState({ modelsOpen: false, skillsMarketplaceOpen: false, skillsMarketplaceReturnTarget: "app", skillsMarketplaceReturnSettingsTab: null, projectsOpen: false });
  }, []);
  const navigateToContent = useCallback(() => {
    leaveMarketplace();
    onNavigate?.();
  }, [leaveMarketplace, onNavigate]);
  const handleCatalogBack = useCallback(() => {
    returnFromMarketplace();
    onNavigate?.();
  }, [onNavigate]);

  const openAutomationsPanel = () => navigate(() => {
    closeCodeReview();
    visitNavigationRoot("automations");
  });
  const openCodeReviewPanel = () => navigate(() => {
    closeAutomations();
    useAppStore.setState({
      modelsOpen: false,
      skillsMarketplaceOpen: false,
      skillsMarketplaceReturnTarget: "app",
      skillsMarketplaceReturnSettingsTab: null,
      projectsOpen: false,
    });
    openCodeReview();
  });
  // 49173 yCu5.R combines destination actions and Customize for direct
  // rows. Items inside BwGo.eB (More) only offer their own extra actions.
  const showNavigationMenu = (anchor: HTMLButtonElement, x: number, y: number, label: string, scheduled: boolean, customize: boolean) => {
    setProfileMenu(null);
    setPinnedAppMenu(null);
    setNavigationMenu({ x, y, anchor, label, scheduled, customize });
  };
  const navigationActions = (label: string, scheduled = false) => {
    const customize = appMode === "cowork" && !sidebarCustomizing;
    if (!customize && !scheduled) return {};
    return {
      onContextMenu: (event: MouseEvent<HTMLButtonElement>) => {
        event.preventDefault();
        showNavigationMenu(event.currentTarget, event.clientX, event.clientY, label, scheduled, customize);
      },
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || isImeComposingEvent(event)
          || !(event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) return;
        event.preventDefault();
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        showNavigationMenu(event.currentTarget, rect.left, rect.bottom, label, scheduled, customize);
      },
    };
  };

  const navigationWidth = `${contentTotalWidth}px`;
  const ActivityIcon = !activityView && needsAttention ? ActivityFilterBadge : ActivityFilter;
  const scheduledLabel = formatMessage({ id: "sidebarElectron.inboxRouteNavLink" });
  const sidebarWidth = embedded ? "100%" : isOpen || floating ? navigationWidth : "0px";
  const openSidebarCustomization = (anchor: HTMLElement | null) => {
    customizeReturnFocus.current = anchor;
    const sidebar = sidebarRef.current;
    if (!sidebar) return;
    const bounds = (sidebar.querySelector(".mc-sidebar-left-inner") ?? sidebar).getBoundingClientRect();
    const firstRow = sidebar.querySelector(".mc-sidebar-primary-actions")?.getBoundingClientRect();
    setCustomizePosition({
      left: bounds.left + 5, width: Math.max(220, bounds.width - 10),
      top: Math.max(bounds.top + 4, (firstRow?.top ?? bounds.top) - 4),
    });
    setSidebarCustomizing(true);
  };
  const closeSidebarCustomization = useCallback(() => {
    setSidebarCustomizing(false);
    const target = customizeReturnFocus.current;
    customizeReturnFocus.current = null;
    // Pinning the last hidden item removes More. Unpinning a direct row
    // removes its own trigger. Keep keyboard focus in this sidebar.
    const fallback = () => sidebarRef.current?.querySelector<HTMLButtonElement>(".mc-sidebar-more > button")
      ?? sidebarRef.current?.querySelector<HTMLButtonElement>(".mc-sidebar-primary-actions > button");
    (target?.isConnected ? target : fallback())?.focus({ preventScroll: true });
  }, [sidebarRef]);
  useEffect(() => {
    if (!isOpen || skillsMarketplaceOpen || appMode !== "cowork") {
      customizeReturnFocus.current = null;
      setSidebarCustomizing(false);
    }
  }, [appMode, isOpen, skillsMarketplaceOpen]);
  const destinationLabels: Record<SidebarDestinationId, string> = {
    codeReview: formatMessage({ id: "sidebarElectron.codeReviewRouteNavLink" }),
    plugins: formatMessage({ id: "sidebarElectron.skillsAppsRouteNavLink" }),
    projects: formatMessage({ id: "sidebarElectron.projectsNavLink" }),
    automations: scheduledLabel,
  };
  const destinationIcons: Record<SidebarDestinationId, ReactNode> = {
    codeReview: <GitPullRequest size={16} />,
    plugins: <SidebarPluginsIcon />,
    projects: <SidebarProjectsIcon />,
    automations: <SidebarScheduledIcon />,
  };
  const openProjectsPanel = () => navigate(() => { closeCodeReview(); visitNavigationRoot("projects"); });
  const openPluginsPanel = () => navigate(() => { closeCodeReview(); visitNavigationRoot("plugins"); });
  const destinationNodes: Record<SidebarDestinationId, ReactNode> = {
    codeReview: reviewAvailable ? <SidebarAction
      icon={<GitPullRequest size={16} />}
      label={destinationLabels.codeReview}
      active={reviewOpen}
      fadeLabel
      onClick={openCodeReviewPanel}
      {...navigationActions(destinationLabels.codeReview)}
    /> : null,
    automations: <SidebarAction
      icon={<SidebarScheduledIcon />}
      label={scheduledLabel}
      fadeLabel
      active={automationsOpen}
      unread={hasUnreadAutomations}
      badge={hasUnreadAutomations ? <span className="mc-sidebar-unread-dot" aria-hidden="true" /> : undefined}
      onClick={openAutomationsPanel}
      {...navigationActions(scheduledLabel, true)}
    />,
    plugins: <SidebarAction fadeLabel icon={<SidebarPluginsIcon />} label={destinationLabels.plugins} active={skillsMarketplaceOpen} onClick={openPluginsPanel} {...navigationActions(destinationLabels.plugins)} />,
    projects: <div className="mc-sidebar-project-destination">
      {(appMode === "code" || projectNavigationVisible) && <SidebarAction icon={<SidebarProjectsIcon />} label={destinationLabels.projects} active={projectsOpen} onClick={openProjectsPanel} {...navigationActions(destinationLabels.projects)} />}
      <span ref={setProjectActionsHost} className="mc-sidebar-project-actions" />
    </div>,
  };
  const destinationAvailable: Record<SidebarDestinationId, boolean> = {
    codeReview: reviewAvailable,
    plugins: true,
    projects: projectNavigationVisible,
    automations: true,
  };
  const moreItems: SidebarMoreMenuItem[] = orderedUnpinnedDestinations(customization)
    .filter((id) => destinationAvailable[id])
    .map((id) => ({
      id,
      label: destinationLabels[id],
      icon: destinationIcons[id],
      active: id === "automations" ? automationsOpen : id === "codeReview" ? reviewOpen : id === "plugins" ? skillsMarketplaceOpen : projectsOpen,
      unread: id === "automations" && hasUnreadAutomations,
      onClick: id === "automations" ? openAutomationsPanel
        : id === "codeReview" ? openCodeReviewPanel
          : id === "plugins" ? openPluginsPanel
            : openProjectsPanel,
      onContextMenu: id === "automations"
        ? (anchor: HTMLButtonElement, x: number, y: number) => showNavigationMenu(anchor, x, y, scheduledLabel, true, false)
        : undefined,
    }));

  return (
    <FloatingSidebarContext.Provider value={hover.open ? hover.retain : null}>
    <aside
      ref={sidebarRef}
      data-app-shell-floating-left-panel={floating || undefined}
      data-testid={floating ? "app-shell-floating-left-panel" : undefined}
      data-pip-obstacle={floating ? "app-shell-floating-left-panel" : undefined}
      className="mc-sidebar-left flex flex-col"
      data-sidebar-navigation-root={skillsMarketplaceOpen ? "catalog" : "threads"}
      data-sidebar-customizing={sidebarCustomizing || undefined}
      data-sidebar-collapsed={isOpen ? undefined : ""}
      data-open={isOpen ? "true" : "false"}
      data-embedded={embedded ? "true" : "false"}
      aria-hidden={!isOpen}
      style={{
        position: floating ? "fixed" : "relative",
        display: "flex",
        flexDirection: "column",
        overflow: "visible",
        ...(isOpen || floating ? { paddingInline: 0, paddingBottom: 0 } : { padding: 0 }),
        boxSizing: "border-box",
        width: sidebarWidth,
        minWidth: 0,
        background: "var(--native-sidebar-background, var(--desktop-shell-background))",
        opacity: isOpen ? 1 : 0,
      }}
    >
      {floating && floatingHeaderRef && <div ref={floatingHeaderRef} className="mc-floating-sidebar-titlebar" />}
      <div className="mc-sidebar-left-viewport">
      <div className="mc-sidebar-left-inner" style={{ width: embedded ? "100%" : navigationWidth }}>
      <div className="mc-sidebar-heading">
      <span className="mc-sidebar-brand">{skillsMarketplaceOpen ? tr("sidebar.customize") : (
        <SourceNavigationButton ref={modeTrigger} className="mc-sidebar-mode-toggle" aria-label={formatMessage({ id: "sidebarElectron.productMode.trigger", defaultMessage: "Switch mode, current mode: {mode}" }, { mode: appMode === "code" ? "Code" : "MiniCode" })} {...modeTriggerProps}>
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
          <SourceNavigationButton aria-label={tr("搜索")} aria-haspopup="dialog" onClick={() => navigate(toggleCommandPalette)} {...navigationActions(tr("搜索"))}>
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

      <nav hidden={skillsMarketplaceOpen} className="mc-sidebar-nav" aria-label={tr("工作区导航")} style={{ display: skillsMarketplaceOpen ? "none" : "flex" }}>
        <div className="mc-sidebar-primary-actions">
          <SidebarAction excludeFromNavigation active={newChatActive} icon={<SidebarNewChatIcon />} label={tr("新聊天")} onClick={startSession} {...navigationActions(tr("新聊天"))} />
        </div>
        {appMode === "code" ? (
          <>
            {destinationNodes.codeReview}
            {destinationNodes.automations}
            {destinationNodes.plugins}
            {destinationNodes.projects}
          </>
        ) : (
          <>
            {orderedPinnedDestinations(customization).map((id) => <Fragment key={id}>{destinationNodes[id]}</Fragment>)}
            {isOpen && moreItems.length > 0 && (
              <SidebarMoreMenu
                label={formatMessage({ id: "sidebarCustomization.moreDestinations" })}
                contextMenuOpen={navigationMenu !== null}
                items={moreItems}
                customizeLabel={formatMessage({ id: "sidebarCustomization.customizeSidebar" })}
                onCustomize={() => openSidebarCustomization(sidebarRef.current?.querySelector<HTMLButtonElement>(".mc-sidebar-more > button") ?? null)}
              />
            )}
          </>
        )}
        {isOpen && navigationMenu && (
          <DesktopContextMenu
            anchor={navigationMenu.anchor}
            ariaLabel={navigationMenu.label}
            position={navigationMenu}
            onClose={() => setNavigationMenu(null)}
            items={[
              ...(navigationMenu.scheduled ? [{
                label: formatMessage({ id: "sidebarElectron.automationsMarkAllRead" }),
                icon: <Check size={15} />,
                nativeIcon: scheduledMarkReadIcon,
                onClick: () => markAllAutomationsRead(Math.max(Date.now(), latestScheduledTaskRunMs)),
              }] : []),
              ...(navigationMenu.scheduled && navigationMenu.customize ? [{ label: "", separator: true }] : []),
              ...(navigationMenu.customize ? [{
                label: formatMessage({ id: "sidebarCustomization.contextMenu.customize" }),
                onClick: () => openSidebarCustomization(navigationMenu.anchor),
              }] : []),
            ]}
          />
        )}
        {pinnedMcpApps.map((pinned) => {
          const isCurrent = activeStandaloneRoute?.kind === "mcp-app"
            && activeStandaloneRoute.server === pinned.server
            && activeStandaloneRoute.toolName === pinned.toolName;
          const label = pinned.label || pinned.toolName;
          return (
            <SidebarAction
              key={`${pinned.server}:${pinned.toolName}`}
              testId={`sidebar-pinned-mcp-${pinned.server}-${pinned.toolName}`}
              title={`${label} (${pinned.server})`}
              icon={<Layers size={16} />}
              label={label}
              active={isCurrent}
              onClick={() => navigate(() => useStandaloneRouteStore.getState().openMcpApp(pinned))}
              onContextMenu={(event) => {
                event.preventDefault();
                setProfileMenu(null);
                setNavigationMenu(null);
                setPinnedAppMenu({ x: event.clientX, y: event.clientY, server: pinned.server, toolName: pinned.toolName });
              }}
            />
          );
        })}
        {isOpen && pinnedAppMenu && (
          <ContextMenu
            ariaLabel={pinnedMcpApps.find((entry) => entry.server === pinnedAppMenu.server && entry.toolName === pinnedAppMenu.toolName)?.label || pinnedAppMenu.toolName}
            position={{ x: pinnedAppMenu.x, y: pinnedAppMenu.y }}
            onClose={() => setPinnedAppMenu(null)}
            items={[
              {
                label: isEn ? "Extension settings" : "扩展设置",
                icon: <Settings size={14} />,
                onClick: () => {
                  publishSettingsDeepLink({
                    section: "plugins",
                    subpath: `plugins/${encodeURIComponent(pinnedAppMenu.server)}/${encodeURIComponent(pinnedAppMenu.toolName)}`,
                  });
                  openSettings("plugins");
                },
              },
              {
                label: isEn ? "Unpin from sidebar" : "取消置顶",
                icon: <Pin size={14} />,
                onClick: () => {
                  setWorkbenchPreferences({
                    pinnedMcpApps: pinnedMcpApps.filter(
                      (entry) => !(entry.server === pinnedAppMenu.server && entry.toolName === pinnedAppMenu.toolName),
                    ),
                  });
                },
              },
            ]}
          />
        )}
      </nav>

      {skillsMarketplaceOpen && <CatalogSidebar key={workingDirectory} workspaceRoot={workingDirectory} searchQuery={catalogQuery ?? ""} onBack={handleCatalogBack} onNavigate={onNavigate} />}
      <div hidden={skillsMarketplaceOpen} className="mc-sidebar-mode-content" data-mode={appMode} style={skillsMarketplaceOpen ? { display: "none" } : undefined}>
          <ConversationsTab
            conversationId={conversationId ?? ""}
            onNavigate={navigateToContent}
            onSetConfirmDialog={setConfirmDialog}
            showRecent
            activityView={activityView}
            onAttentionChange={setNeedsAttention}
            projectActionsHost={projectActionsHost}
            onProjectNavigationChange={setProjectNavigationVisible}
          />
      </div>

      <div className="mc-sidebar-footer">
        <button ref={profileTrigger} type="button" className="mc-sidebar-profile-button" aria-label={tr("打开个人资料菜单")} aria-haspopup="menu" aria-expanded={Boolean(profileMenu)} onClick={event => {
          const bounds = event.currentTarget.getBoundingClientRect();
          setNavigationMenu(null);
          setPinnedAppMenu(null);
          setProfileMenu(profileMenu ? null : { x: bounds.left, y: bounds.top });
        }}><AccountRailAvatar size={16} /><span className="mc-sidebar-profile-label">{tr("设置")}</span></button>
      </div>
      {isOpen && profileMenu && <ProfileAccountMenu
        position={profileMenu}
        anchor={profileTrigger.current!}
        returnFocusTo={profileTrigger.current!}
        side="top"
        align="start"
        style={{ width: Math.max(248, sidebarRef.current!.getBoundingClientRect().width - 16) }}
        pets={pets}
        petState={petState}
        onOpenSettings={() => navigate(() => { useAppStore.getState().setSettingsTab("general"); toggleSettings(); })}
        onClose={() => setProfileMenu(null)}
      />}
      </div>
      </div>
      {isOpen && !skillsMarketplaceOpen && modeMenu && <SidebarModeMenu menu={modeMenu} mode={appMode === "code" ? "code" : "cowork"} onClose={closeModeMenu} onRestoreFocus={() => {
        const stillOpen = embedded || hover.open || useAppStore.getState().leftSidebarWidth > 0;
        if (stillOpen) modeTrigger.current?.focus();
        else {
          const toggle = document.querySelector<HTMLButtonElement>(".mc-header-start button:not([aria-haspopup])")
            ?? document.querySelector<HTMLButtonElement>('.mc-header [data-testid="header-layout-primary-sidebar"]');
          toggle?.focus();
        }
      }} onSelect={mode => navigate(() => selectWorkbenchAppMode(mode))} />}
      {!embedded && (isOpen || resizeHandleProps.isResizing) && <LeftSidebarResizeHandle {...resizeHandleProps} />}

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
      {sidebarCustomizing && customizePosition && (
        <SidebarCustomizationPanel
          items={customization.order.filter(id => destinationAvailable[id]).map(id => ({ id, label: destinationLabels[id], icon: destinationIcons[id] }))}
          pinned={customization.pinned}
          position={customizePosition}
          onToggle={setSidebarDestinationPinned}
          onReorder={reorderSidebarDestinations}
          onReset={resetSidebarCustomization}
          onClose={closeSidebarCustomization}
        />
      )}
    </aside>
    </FloatingSidebarContext.Provider>
  );
};

function CatalogSidebar({ workspaceRoot, searchQuery, onBack, onNavigate }: { workspaceRoot: string; searchQuery: string; onBack: () => void; onNavigate?: () => void }) {
  const { t: tr, locale, formatMessage } = useI18n();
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
      <SidebarAction excludeFromNavigation icon={<SettingsSourceIcon icon="settingsBack" />} label={formatMessage({ id: "settings.nav.back" })} onClick={onBack} />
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
  unread = false,
  fadeLabel = false,
  badge,
  title,
  testId,
  excludeFromNavigation,
  onClick,
  onContextMenu,
  onKeyDown,
}: {
  icon: ReactNode;
  label: string;
  active?: boolean;
  unread?: boolean;
  fadeLabel?: boolean;
  badge?: ReactNode;
  title?: string;
  testId?: string;
  excludeFromNavigation?: boolean;
  onClick: () => void;
  onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) => (
  <button
    type="button"
    className="mc-sidebar-action"
    data-testid={testId}
    data-sidebar-cycle-item={excludeFromNavigation ? undefined : ""}
    data-unread={unread ? "true" : undefined}
    aria-current={active ? "page" : undefined}
    data-active={active ? "true" : undefined}
    title={title}
    onClick={onClick}
    onContextMenu={onContextMenu}
    onKeyDown={onKeyDown}
  >
    <span className="mc-sidebar-action-icon" aria-hidden="true">{icon}</span>
    {fadeLabel ? <span className="mc-sidebar-action-label">{label}</span> : <SidebarMarqueeText>{label}</SidebarMarqueeText>}
    {badge}
  </button>
);
