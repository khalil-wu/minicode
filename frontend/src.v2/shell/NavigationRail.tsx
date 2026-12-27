import { Check, Layers, Pin, Settings } from "../lib/icons";
import { useI18n } from "../i18n";
import { CalendarCheck, CalendarCheckFill, Folder, House, HouseOutline, MoreHorizontal, Plugin, PluginFill } from "../lib/codex-source-icons";
import { MenuSourceIcon } from "../lib/menu-source-icons";
import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../stores";
import { visitNavigationRoot } from "../lib/page-navigation";
import { openSettings, publishSettingsDeepLink } from "../lib/settings-navigation";
import { useStandaloneRouteStore } from "../lib/standalone-routes";
import { markAllAutomationsRead, useAutomationsReadAt, useAutomationsUnreadCount } from "../lib/automations-navigation";
import { ContextMenu } from "../components/ContextMenu";
import { desktop, type DesktopPetState } from "../desktop/runtime";
import { pushToast } from "../overlays/ToastContainer";
import { ProfileAccountMenu } from "./AccountMenu";
import "./ShellMenus.css";
import "./NavigationRail.css";

export function NavigationRail({ onExpandSidebar }: { onExpandSidebar?: () => void }) {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const appMode = useAppStore(state => state.appMode);
  const settingsOpen = useAppStore(state => state.settingsOpen);
  const modelsOpen = useAppStore(state => state.modelsOpen);
  const explicitAutomationUnread = useAutomationsUnreadCount();
  const automationsReadAt = useAutomationsReadAt();
  const latestScheduledTaskRunMs = useAppStore(state =>
    state.scheduledTasks.reduce((latest, task) => {
      const lastRunMs = task.last_run_at ? Date.parse(task.last_run_at) : 0;
      return Number.isFinite(lastRunMs) && lastRunMs > latest ? lastRunMs : latest;
    }, 0),
  );
  const hasScheduledTaskUnread = latestScheduledTaskRunMs > automationsReadAt;
  const hasUnreadAutomations = explicitAutomationUnread > 0 || hasScheduledTaskUnread;
  const activeRoot = useAppStore(state => state.pageNavigation.activeRoot);
  const railDestination = settingsOpen
    ? null
    : modelsOpen
      ? null
      : activeRoot === "home" && appMode === "code"
        ? null
        : activeRoot;
  const glyphDestination = railDestination ?? (
    settingsOpen
      ? (activeRoot === "automations" || activeRoot === "plugins" || activeRoot === "projects" ? activeRoot : "home")
      : null
  );
  const HomeIcon = glyphDestination === "home" ? House : HouseOutline;
  const AutomationsIcon = glyphDestination === "automations" ? CalendarCheckFill : CalendarCheck;
  const PluginsIcon = glyphDestination === "plugins" ? PluginFill : Plugin;
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null);
  const [automationsMenu, setAutomationsMenu] = useState<{ x: number; y: number } | null>(null);
  const [settingsMenu, setSettingsMenu] = useState<{ x: number; y: number } | null>(null);
  const [pinnedAppMenu, setPinnedAppMenu] = useState<{ x: number; y: number; server: string; toolName: string } | null>(null);
  const pinnedMcpApps = useAppStore((state) => state.workbenchPreferences.pinnedMcpApps);
  const setWorkbenchPreferences = useAppStore((state) => state.setWorkbenchPreferences);
  const activeStandaloneRoute = useStandaloneRouteStore((state) => state.activeRoute);
  const moreTrigger = useRef<HTMLButtonElement>(null);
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
  const showSettings = (tab: "workspaceGit" | "general") => {
    const state = useAppStore.getState();
    state.setSettingsTab(tab);
    if (!state.settingsOpen) state.toggleSettings();
  };
  return <nav className="mc-navigation-rail" aria-label={tr("应用导航")} onDoubleClick={event => {
    const target = event.target;
    if (event.defaultPrevented || !(target instanceof Element) || !event.currentTarget.contains(target)
      || target.closest('button, a, input, select, textarea, [role="button"], [role="link"], [role="menuitem"], [contenteditable="true"]')) return;
    onExpandSidebar?.();
  }}>
    <div className="mc-navigation-rail-main">
      <button type="button" title={formatMessage({ id: "sidebarElectron.productMode.home" })} aria-label={formatMessage({ id: "sidebarElectron.productMode.home" })} aria-current={railDestination === "home" ? "page" : undefined} data-active={glyphDestination === "home" ? "true" : undefined} onClick={() => visitNavigationRoot("home")}><HomeIcon size={20} /></button>
      <button
        type="button"
        title={tr("定时任务")}
        aria-label={tr("定时任务")}
        aria-current={railDestination === "automations" ? "page" : undefined}
        data-active={glyphDestination === "automations" ? "true" : undefined}
        data-unread={hasUnreadAutomations ? "true" : undefined}
        onClick={() => visitNavigationRoot("automations")}
        onContextMenu={(event) => {
          event.preventDefault();
          setMoreMenu(null);
          setSettingsMenu(null);
          setAutomationsMenu({ x: event.clientX, y: event.clientY });
        }}
      >
        <AutomationsIcon size={20} />
        {hasUnreadAutomations && <span className="mc-rail-unread-dot" aria-hidden="true" />}
      </button>
      {automationsMenu && (
        <ContextMenu
          ariaLabel={tr("定时任务")}
          position={automationsMenu}
          onClose={() => setAutomationsMenu(null)}
          items={[
            {
              label: isEn ? "Mark all as read" : "全部标为已读",
              icon: <Check size={15} />,
              disabled: !hasUnreadAutomations,
              onClick: () => markAllAutomationsRead(Math.max(Date.now(), latestScheduledTaskRunMs)),
            },
          ]}
        />
      )}
      <button type="button" title={tr("插件")} aria-label={tr("插件")} aria-current={railDestination === "plugins" ? "page" : undefined} data-active={glyphDestination === "plugins" ? "true" : undefined} onClick={() => visitNavigationRoot("plugins")}><PluginsIcon size={20} /></button>
      {pinnedMcpApps.map((pinned) => {
        const isCurrent = activeStandaloneRoute?.kind === "mcp-app"
          && activeStandaloneRoute.server === pinned.server
          && activeStandaloneRoute.toolName === pinned.toolName;
        const label = pinned.label || pinned.toolName;
        return (
          <button
            key={`${pinned.server}:${pinned.toolName}`}
            type="button"
            data-testid={`nav-rail-pinned-mcp-${pinned.server}-${pinned.toolName}`}
            title={`${label} (${pinned.server})`}
            aria-label={label}
            aria-current={isCurrent ? "page" : undefined}
            onClick={() => useStandaloneRouteStore.getState().openMcpApp(pinned)}
            onContextMenu={(event) => {
              event.preventDefault();
              setMoreMenu(null);
              setSettingsMenu(null);
              setAutomationsMenu(null);
              setPinnedAppMenu({ x: event.clientX, y: event.clientY, server: pinned.server, toolName: pinned.toolName });
            }}
          >
            <Layers size={18} />
          </button>
        );
      })}
      {pinnedAppMenu && (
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
      <div className="mc-navigation-rail-more">
        <button
          ref={moreTrigger}
          type="button"
          title={tr("探索")}
          aria-label={tr("探索")}
          aria-current={railDestination === "projects" ? "page" : undefined}
          data-active={glyphDestination === "projects" ? "true" : undefined}
          aria-haspopup="menu"
          aria-expanded={Boolean(moreMenu)}
          onClick={(event) => {
            event.stopPropagation();
            const bounds = event.currentTarget.getBoundingClientRect();
            setSettingsMenu(null);
            setAutomationsMenu(null);
            setPinnedAppMenu(null);
            setMoreMenu(moreMenu ? null : { x: bounds.right + 4, y: bounds.top });
          }}
        ><MoreHorizontal size={20} /></button>
        {moreMenu && <ContextMenu
          className="mc-rail-explore-menu"
          ariaLabel={tr("探索")}
          position={moreMenu}
          anchor={moreTrigger.current ?? undefined}
          returnFocusTo={moreTrigger.current ?? undefined}
          side="right"
          align="start"
          alignOffset={-1.5}
          onClose={() => setMoreMenu(null)}
          items={[
            { label: tr("项目"), icon: <Folder size={16} />, onClick: () => visitNavigationRoot("projects") },
          ]}
        />}
      </div>
    </div>
    <button
      ref={profileTrigger}
      type="button"
      title={tr("打开个人资料菜单")}
      aria-label={tr("打开个人资料菜单")}
      className="mc-navigation-rail-settings"
      aria-current={settingsOpen ? "page" : undefined}
      data-active={settingsOpen ? "true" : undefined}
      aria-haspopup="menu"
      aria-expanded={Boolean(settingsMenu)}
      onClick={event => {
        const bounds = event.currentTarget.getBoundingClientRect();
        setMoreMenu(null);
        setAutomationsMenu(null);
        setPinnedAppMenu(null);
        setSettingsMenu(settingsMenu ? null : { x: bounds.right + 4, y: bounds.bottom });
      }}
    ><MenuSourceIcon kind="settings" /></button>
    {settingsMenu && <ProfileAccountMenu
      position={settingsMenu}
      anchor={profileTrigger.current!}
      returnFocusTo={profileTrigger.current!}
      side="right"
      align="end"
      alignOffset={-4}
      pets={pets}
      petState={petState}
      onOpenSettings={() => showSettings("general")}
      onClose={() => setSettingsMenu(null)}
    />}
  </nav>;
}
